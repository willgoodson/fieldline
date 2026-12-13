import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import Type from 'typebox';
import { authenticateClient, loadActivePrincipal } from './clients.js';
import type { Principal, Scope } from './principal.js';
import {
  CODE_GRANT_LIMIT, REFRESH_GRANT_LIMIT, SIGN_IN_CODE_GRANT, createSession, deviceFromUserAgent, isPerson, rateLimiter,
  redeemSignInCode, rotateRefreshToken, type IssuedRefresh,
} from './sessions.js';
import { forbidden, unauthorized } from '../lib/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
    /** The sign-in session (device) the access token was issued from, if any. */
    sessionId: string | null;
  }
  interface FastifyInstance {
    requireScope: (...scopes: Scope[]) => preHandlerAsyncHookHandler;
  }
}

const ISSUER = 'field-jms';

/**
 * OAuth2 token endpoint plus bearer-token authentication.
 * Grants: client_credentials (services and people), refresh_token and the sign-in-code grant (people only).
 * Access tokens carry the client id, granted scopes and, for people with a session, the session id (`sid`).
 * The client row (and the session) is re-read on each request, so deactivation and sign-out apply immediately.
 */
export async function authPlugin(app: FastifyInstance) {
  const key = new TextEncoder().encode(app.config.tokenSecret);

  app.decorateRequest('principal', null);
  app.decorateRequest('sessionId', null);
  const codeLimit = rateLimiter(CODE_GRANT_LIMIT, 15 * 60_000);
  const refreshLimit = rateLimiter(REFRESH_GRANT_LIMIT, 15 * 60_000);

  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return;
    try {
      const { payload } = await jwtVerify(header.slice(7), key, { issuer: ISSUER, algorithms: ['HS256'] });
      const sid = typeof payload.sid === 'string' ? payload.sid : null;
      const principal = payload.sub ? await loadActivePrincipal(app.db, payload.sub, sid) : null;
      if (!principal) return;
      req.sessionId = sid;
      const granted = typeof payload.scope === 'string' ? payload.scope.split(' ') : [];
      req.principal = { ...principal, scopes: principal.scopes.filter((s) => granted.includes(s)) };
    } catch {
      // Invalid or expired token: leave unauthenticated; requireScope answers 401.
    }
  });

  app.decorate('requireScope', (...scopes: Scope[]) => async (req: FastifyRequest) => {
    if (!req.principal) throw unauthorized();
    const missing = scopes.filter((s) => !req.principal!.scopes.includes(s));
    if (missing.length) throw forbidden(`missing scope: ${missing.join(', ')}`);
  });

  app.get('/me', {
    schema: {
      tags: ['auth'],
      summary: 'The authenticated client: role, effective scopes, org and departments',
      response: {
        200: Type.Object({
          clientId: Type.String(), name: Type.String(), role: Type.String(), scopes: Type.Array(Type.String()),
          orgId: Type.Union([Type.String(), Type.Null()]), departments: Type.Array(Type.String()),
        }),
      },
    },
  }, async (req) => {
    if (!req.principal) throw unauthorized();
    return req.principal;
  });

  // RFC 6749 allows form-encoded token requests.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  const signAccess = (clientId: string, scopes: string[], sid: string | null) => {
    const jwt = new SignJWT({ scope: scopes.join(' '), ...(sid ? { sid } : {}) })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(clientId)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + app.config.tokenTtlSeconds);
    return jwt.sign(key);
  };
  const tokenResponse = async (clientId: string, scopes: string[], refresh: IssuedRefresh | null) => ({
    access_token: await signAccess(clientId, scopes, refresh?.sessionId ?? null),
    token_type: 'Bearer' as const,
    expires_in: app.config.tokenTtlSeconds,
    scope: scopes.join(' '),
    ...(refresh ? { refresh_token: refresh.refreshToken, refresh_expires_in: refresh.refreshExpiresIn } : {}),
  });
  const grantError = (reply: FastifyReply, status: number, error: string, description: string) =>
    reply.code(status).header('cache-control', 'no-store').send({ error, error_description: description });
  const limited = (reply: FastifyReply, wait: number) =>
    reply.code(429).header('retry-after', String(wait)).send({ error: 'too_many_requests', error_description: `Too many sign-in attempts. Try again in ${Math.ceil(wait / 60)} minutes.` });

  app.post(
    '/oauth/token',
    {
      schema: {
        tags: ['auth'],
        summary: 'Get an access token (client credentials, refresh token or sign-in code)',
        description:
          'Form-encoded or JSON. `client_credentials`: credentials in the body or with HTTP Basic auth; `scope` optionally narrows '
          + 'the granted scopes; people (any role but service) also get a refresh token with `issue_refresh=true`. '
          + `\`${SIGN_IN_CODE_GRANT}\`: redeem a one-time code from POST /clients/{id}/sign-in-codes (\`code\`, optional \`device_label\`); always returns a refresh token. `
          + '`refresh_token`: rotates the refresh token (the old one stops working; reusing it signs that device out) and '
          + 're-reads the person\'s scopes. Refresh tokens last JMS_REFRESH_TTL_DAYS from their last use.',
        body: Type.Object({
          grant_type: Type.Union([Type.Literal('client_credentials'), Type.Literal('refresh_token'), Type.Literal(SIGN_IN_CODE_GRANT)]),
          client_id: Type.Optional(Type.String()),
          client_secret: Type.Optional(Type.String()),
          scope: Type.Optional(Type.String()),
          issue_refresh: Type.Optional(Type.Boolean({ description: 'client_credentials only: also start a refresh-token session (people only)' })),
          refresh_token: Type.Optional(Type.String({ maxLength: 200 })),
          code: Type.Optional(Type.String({ maxLength: 40 })),
          device_label: Type.Optional(Type.String({ maxLength: 80, description: 'Name for this device in the list of signed-in devices' })),
        }),
        response: {
          200: Type.Object({
            access_token: Type.String(),
            token_type: Type.Literal('Bearer'),
            expires_in: Type.Integer(),
            scope: Type.String(),
            refresh_token: Type.Optional(Type.String()),
            refresh_expires_in: Type.Optional(Type.Integer({ description: 'Seconds the refresh token stays valid if unused' })),
          }),
        },
      },
    },
    async (req, reply: FastifyReply) => {
      const body = req.body as {
        grant_type: string; client_id?: string; client_secret?: string; scope?: string;
        issue_refresh?: boolean; refresh_token?: string; code?: string; device_label?: string;
      };
      reply.header('cache-control', 'no-store');
      const ttlDays = app.config.refreshTtlDays;
      const deviceLabel = body.device_label?.trim().slice(0, 80) || deviceFromUserAgent(req.headers['user-agent']);

      if (body.grant_type === 'refresh_token') {
        const wait = refreshLimit(req.ip);
        if (wait) return limited(reply, wait);
        if (!body.refresh_token) return grantError(reply, 400, 'invalid_request', 'refresh_token is required.');
        const r = await rotateRefreshToken(app.db, body.refresh_token, ttlDays, req.id);
        if (!r.ok) {
          return grantError(reply, 400, 'invalid_grant', r.reason === 'reused'
            ? 'This sign-in was already refreshed elsewhere, so it has been ended for safety. Sign in again.'
            : 'This sign-in has ended or expired. Sign in again.');
        }
        // Scopes come from the client row now, narrowed to what the session asked for at sign-in.
        const principal = await loadActivePrincipal(app.db, r.issued.clientId);
        if (!principal) return grantError(reply, 400, 'invalid_grant', 'This sign-in has ended. Sign in again.');
        const scopes = r.issued.scope ? principal.scopes.filter((s) => r.issued.scope!.includes(s)) : principal.scopes;
        return tokenResponse(principal.clientId, scopes, r.issued);
      }

      if (body.grant_type === SIGN_IN_CODE_GRANT) {
        const wait = codeLimit(req.ip);
        if (wait) return limited(reply, wait);
        if (!body.code) return grantError(reply, 400, 'invalid_request', 'code is required.');
        const r = await redeemSignInCode(app.db, app.config.tokenSecret, body.code);
        if (!r.ok) {
          return grantError(reply, 400, 'invalid_grant', {
            invalid: 'That code is wrong, has expired or was already used. Check it, or ask your admin for a new one.',
            locked: 'That code was tried too many times and no longer works. Ask your admin for a new one.',
            inactive: 'This sign-in is switched off. Ask your admin.',
          }[r.reason]);
        }
        const principal = await loadActivePrincipal(app.db, r.clientId);
        if (!principal) return grantError(reply, 400, 'invalid_grant', 'This sign-in is switched off. Ask your admin.');
        const refresh = await createSession(app.db, {
          clientId: principal.clientId, method: 'sign_in_code', deviceLabel, scope: null, ttlDays,
          actor: { clientId: principal.clientId, name: principal.name, role: principal.role }, requestId: req.id,
        });
        return tokenResponse(principal.clientId, principal.scopes, refresh);
      }

      let id = body.client_id;
      let secret = body.client_secret;
      const basic = req.headers.authorization;
      if (basic?.startsWith('Basic ')) {
        const decoded = Buffer.from(basic.slice(6), 'base64').toString('utf8');
        const i = decoded.indexOf(':');
        if (i > 0) {
          id = decodeURIComponent(decoded.slice(0, i));
          secret = decodeURIComponent(decoded.slice(i + 1));
        }
      }
      const principal = id && secret ? await authenticateClient(app.db, id, secret) : null;
      if (!principal) {
        return reply.code(401).header('www-authenticate', 'Basic realm="field-jms"').send({ error: 'invalid_client' });
      }
      const requested = body.scope?.split(' ').filter(Boolean);
      const scopes = requested ? principal.scopes.filter((s) => requested.includes(s)) : principal.scopes;
      // Services keep plain client credentials: no refresh token, even if asked.
      const refresh = body.issue_refresh && isPerson(principal.role)
        ? await createSession(app.db, {
          clientId: principal.clientId, method: 'client_credentials', deviceLabel, scope: requested ?? null, ttlDays,
          actor: { clientId: principal.clientId, name: principal.name, role: principal.role }, requestId: req.id,
        })
        : null;
      return tokenResponse(principal.clientId, scopes, refresh);
    },
  );
}
