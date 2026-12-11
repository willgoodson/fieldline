import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import Type from 'typebox';
import { authenticateClient, loadActivePrincipal } from './clients.js';
import type { Principal, Scope } from './principal.js';
import { forbidden, unauthorized } from '../lib/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
  interface FastifyInstance {
    requireScope: (...scopes: Scope[]) => preHandlerAsyncHookHandler;
  }
}

const ISSUER = 'field-jms';

/**
 * OAuth2 client-credentials token endpoint plus bearer-token authentication.
 * Tokens carry only the client id and granted scopes; the client row is re-read
 * on each request so deactivation and role changes apply immediately.
 */
export async function authPlugin(app: FastifyInstance) {
  const key = new TextEncoder().encode(app.config.tokenSecret);

  app.decorateRequest('principal', null);

  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return;
    try {
      const { payload } = await jwtVerify(header.slice(7), key, { issuer: ISSUER, algorithms: ['HS256'] });
      const principal = payload.sub ? await loadActivePrincipal(app.db, payload.sub) : null;
      if (!principal) return;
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

  app.post(
    '/oauth/token',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange client credentials for an access token (OAuth2 client_credentials)',
        description: 'Credentials may be sent in the body or with HTTP Basic auth. `scope` optionally narrows the granted scopes.',
        body: Type.Object({
          grant_type: Type.Literal('client_credentials'),
          client_id: Type.Optional(Type.String()),
          client_secret: Type.Optional(Type.String()),
          scope: Type.Optional(Type.String()),
        }),
        response: {
          200: Type.Object({
            access_token: Type.String(),
            token_type: Type.Literal('Bearer'),
            expires_in: Type.Integer(),
            scope: Type.String(),
          }),
        },
      },
    },
    async (req, reply: FastifyReply) => {
      const body = req.body as { client_id?: string; client_secret?: string; scope?: string };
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
      const token = await new SignJWT({ scope: scopes.join(' ') })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(principal.clientId)
        .setIssuer(ISSUER)
        .setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + app.config.tokenTtlSeconds)
        .sign(key);
      return { access_token: token, token_type: 'Bearer' as const, expires_in: app.config.tokenTtlSeconds, scope: scopes.join(' ') };
    },
  );
}
