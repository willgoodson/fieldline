import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import pg from 'pg';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { errorResponses, Nullable } from '../api/schemas.js';
import { withTx, type Queryable, type Tx } from '../db/pool.js';
import { emitEvent, type Actor } from '../events/emit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { hmacSha256Hex, randomSecret, sha256Hex } from '../lib/secrets.js';
import { actorOf } from './principal.js';

// Person sign-in sessions: refresh tokens per device, and one-time sign-in codes an admin hands out.
//
// A session is a family of refresh tokens. Each refresh rotates the token (the old row points at its replacement);
// presenting a replaced token again means it was copied, so the whole family is revoked. Access tokens issued from a
// session carry its id (`sid`), and the auth hook checks the session is still live, so "sign out" takes effect at once.

export const SIGN_IN_CODE_GRANT = 'urn:field-jms:sign-in-code';
/** Roles that are people. Service clients never get refresh tokens or sign-in codes. */
export const PERSON_ROLES = ['admin', 'dispatcher', 'department_lead', 'technician', 'contractor', 'read_only'];
export const isPerson = (role: string) => PERSON_ROLES.includes(role);

/** No 0/O, 1/I/L: easy to read aloud and type on a phone. */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_TTL_HOURS = 24;
export const CODE_MAX_ATTEMPTS = 5;
/** A refresh retried with the previous token this soon after rotating (the answer was lost on a bad signal) is not theft. */
const ROTATION_GRACE_SECONDS = 30;

/** System actor for revocations that no signed-in person asked for directly. */
export const ACCESS_CONTROL_ACTOR: Actor = { clientId: 'system', name: 'access-control', role: 'service' };

async function inTx<T>(q: Queryable, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return q instanceof pg.Pool ? withTx(q, fn) : fn(q as Tx);
}

const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ---------------------------------------------------------------------------
// Sign-in codes
// ---------------------------------------------------------------------------

/** Upper-cases and drops spaces and dashes; returns null unless 8 characters from the code alphabet remain. */
export function normalizeCode(raw: string): string | null {
  const c = raw.toUpperCase().replace(/[\s-]/g, '');
  return c.length === 8 && [...c].every((ch) => CODE_ALPHABET.includes(ch)) ? c : null;
}
const formatCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
const lookupHash = (secret: string, code: string) => hmacSha256Hex(secret, `sign-in-code-lookup:${code.slice(0, 4)}`);
const codeHash = (secret: string, code: string) => hmacSha256Hex(secret, `sign-in-code:${code}`);

export interface IssuedCode {
  code: string;
  link: string;
  clientId: string;
  expiresAt: string;
}

/**
 * Issues a one-time code for a person (shown once). Earlier unused codes for the same person stop working.
 * Throws for a client that is missing (null), inactive or a service.
 */
export async function createSignInCode(
  db: Queryable, pepper: string, clientId: string, actor: Actor, requestId?: string | null,
): Promise<IssuedCode | null> {
  return inTx(db, async (tx) => {
    const { rows } = await tx.query<{ id: string; role: string; active: boolean }>('SELECT id, role, active FROM api_clients WHERE id = $1 FOR UPDATE', [clientId]);
    const client = rows[0];
    if (!client) return null;
    if (!client.active) throw conflict('client_inactive', 'This person is deactivated. Reactivate them before issuing a sign-in code.');
    if (!isPerson(client.role)) throw badRequest('not_a_person', 'Sign-in codes are for people. Service clients sign in with their client ID and secret.');
    await tx.query('UPDATE sign_in_codes SET expires_at = LEAST(expires_at, now()) WHERE client_id = $1 AND used_at IS NULL', [clientId]);
    let code = '';
    for (let i = 0; i < 10; i++) {
      code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      const clash = await tx.query('SELECT 1 FROM sign_in_codes WHERE lookup_hash = $1 AND used_at IS NULL AND expires_at > now()', [lookupHash(pepper, code)]);
      if (!clash.rowCount) break;
    }
    const { rows: ins } = await tx.query<{ expires_at: Date }>(
      `INSERT INTO sign_in_codes (id, lookup_hash, code_hash, client_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING expires_at`,
      [newId('sic'), lookupHash(pepper, code), codeHash(pepper, code), clientId, actor.clientId === 'system' ? null : actor.clientId, CODE_TTL_HOURS],
    );
    const expiresAt = ins[0]!.expires_at.toISOString();
    await emitEvent(tx, { type: 'sign_in_code.created', subject: `client:${clientId}`, actor, requestId, data: { clientId, expiresAt } });
    const formatted = formatCode(code);
    return { code: formatted, link: `/signin/#code=${formatted}`, clientId, expiresAt };
  });
}

export type CodeOutcome = { ok: true; clientId: string } | { ok: false; reason: 'invalid' | 'locked' | 'inactive' };

/** Redeems a code once. A wrong code that matches a live code's first half counts as a failed attempt on that code. */
export async function redeemSignInCode(db: Queryable, pepper: string, raw: string): Promise<CodeOutcome> {
  const code = normalizeCode(raw);
  if (!code) return { ok: false, reason: 'invalid' };
  return inTx(db, async (tx) => {
    const { rows } = await tx.query<{ id: string; code_hash: string; client_id: string; attempts: number; active: boolean; role: string }>(
      `SELECT s.id, s.code_hash, s.client_id, s.attempts, c.active, c.role
         FROM sign_in_codes s JOIN api_clients c ON c.id = s.client_id
        WHERE s.lookup_hash = $1 AND s.used_at IS NULL AND s.expires_at > now()
        FOR UPDATE OF s`,
      [lookupHash(pepper, code)],
    );
    const hash = codeHash(pepper, code);
    const hit = rows.find((r) => sameHash(r.code_hash, hash));
    if (!hit) {
      if (rows.length) await tx.query('UPDATE sign_in_codes SET attempts = attempts + 1 WHERE id = ANY($1)', [rows.map((r) => r.id)]);
      return { ok: false, reason: rows.some((r) => r.attempts + 1 >= CODE_MAX_ATTEMPTS) ? 'locked' : 'invalid' };
    }
    if (hit.attempts >= CODE_MAX_ATTEMPTS) return { ok: false, reason: 'locked' };
    if (!hit.active || !isPerson(hit.role)) return { ok: false, reason: 'inactive' };
    await tx.query('UPDATE sign_in_codes SET used_at = now() WHERE id = $1', [hit.id]);
    return { ok: true, clientId: hit.client_id };
  });
}

// ---------------------------------------------------------------------------
// Sessions (refresh-token families)
// ---------------------------------------------------------------------------

export type AuthMethod = 'client_credentials' | 'sign_in_code' | 'oidc';

export interface NewSession {
  clientId: string;
  method: AuthMethod;
  deviceLabel: string | null;
  scope: string[] | null;
  ttlDays: number;
  actor: Actor;
  requestId?: string | null;
}

export interface IssuedRefresh {
  sessionId: string;
  refreshToken: string;
  refreshExpiresIn: number;
  scope: string[] | null;
  clientId: string;
}

const refreshHash = (token: string) => sha256Hex(token);
const newRefreshToken = () => `rt_${randomSecret(32)}`;

async function insertRow(tx: Tx, s: { clientId: string; familyId: string; method: string; deviceLabel: string | null; scope: string[] | null; ttlDays: number }) {
  const token = newRefreshToken();
  const id = newId('ses');
  await tx.query(
    `INSERT INTO auth_sessions (id, client_id, family_id, refresh_hash, device_label, auth_method, scope, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
    [id, s.clientId, s.familyId, refreshHash(token), s.deviceLabel, s.method, s.scope, Math.round(s.ttlDays * 86_400)],
  );
  return { id, token };
}

/** Starts a session (a signed-in device) and returns its first refresh token. */
export async function createSession(db: Queryable, s: NewSession): Promise<IssuedRefresh> {
  return inTx(db, async (tx) => {
    const familyId = newId('ses');
    const token = newRefreshToken();
    await tx.query(
      `INSERT INTO auth_sessions (id, client_id, family_id, refresh_hash, device_label, auth_method, scope, expires_at)
       VALUES ($1, $2, $1, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
      [familyId, s.clientId, refreshHash(token), s.deviceLabel, s.method, s.scope, Math.round(s.ttlDays * 86_400)],
    );
    await emitEvent(tx, {
      type: 'session.created', subject: `client:${s.clientId}`, actor: s.actor, requestId: s.requestId,
      data: { clientId: s.clientId, sessionId: familyId, deviceLabel: s.deviceLabel, method: s.method },
    });
    return { sessionId: familyId, refreshToken: token, refreshExpiresIn: Math.round(s.ttlDays * 86_400), scope: s.scope, clientId: s.clientId };
  });
}

interface SessionRow {
  id: string;
  client_id: string;
  family_id: string;
  device_label: string | null;
  auth_method: string;
  scope: string[] | null;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_by: string | null;
}

export type RefreshOutcome = { ok: true; issued: IssuedRefresh } | { ok: false; reason: 'invalid' | 'reused' };

/**
 * Rotates a refresh token. Sliding expiry: the new token lasts `ttlDays` from now. Presenting a token that was already
 * replaced revokes the whole session, except a retry within a few seconds whose replacement was never used.
 */
export async function rotateRefreshToken(db: Queryable, token: string, ttlDays: number, requestId?: string | null): Promise<RefreshOutcome> {
  return inTx(db, async (tx) => {
    const { rows } = await tx.query<SessionRow & { active: boolean; role: string; name: string }>(
      `SELECT s.*, c.active, c.role, c.name FROM auth_sessions s JOIN api_clients c ON c.id = s.client_id
        WHERE s.refresh_hash = $1 FOR UPDATE OF s`,
      [refreshHash(token)],
    );
    let row = rows[0];
    if (!row || row.revoked_at) return { ok: false, reason: 'invalid' };
    const actor = { clientId: row.client_id, name: row.name, role: row.role };
    if (row.replaced_by) {
      const { rows: next } = await tx.query<SessionRow>(
        `SELECT * FROM auth_sessions WHERE id = $1 AND replaced_by IS NULL AND revoked_at IS NULL
            AND created_at > now() - make_interval(secs => $2) FOR UPDATE`,
        [row.replaced_by, ROTATION_GRACE_SECONDS],
      );
      if (!next[0]) {
        await revokeFamily(tx, row.family_id, 'refresh_token_reused', actor, requestId);
        return { ok: false, reason: 'reused' };
      }
      row = { ...row, ...next[0] }; // retry: rotate from the unused replacement instead
    }
    if (row.expires_at <= new Date() || !row.active || !isPerson(row.role)) {
      if (row.expires_at > new Date()) await revokeFamily(tx, row.family_id, 'client_inactive', ACCESS_CONTROL_ACTOR, requestId);
      return { ok: false, reason: 'invalid' };
    }
    const fresh = await insertRow(tx, { clientId: row.client_id, familyId: row.family_id, method: row.auth_method, deviceLabel: row.device_label, scope: row.scope, ttlDays });
    await tx.query('UPDATE auth_sessions SET replaced_by = $2, last_used_at = now() WHERE id = $1', [row.id, fresh.id]);
    return {
      ok: true,
      issued: { sessionId: row.family_id, refreshToken: fresh.token, refreshExpiresIn: Math.round(ttlDays * 86_400), scope: row.scope, clientId: row.client_id },
    };
  });
}

/** Ends one session (device). Returns false if it was not live. */
export async function revokeFamily(q: Queryable, familyId: string, reason: string, actor: Actor, requestId?: string | null): Promise<boolean> {
  return inTx(q, async (tx) => {
    const { rows } = await tx.query<{ client_id: string }>(
      `UPDATE auth_sessions SET revoked_at = now(), revoke_reason = $2
        WHERE family_id = $1 AND revoked_at IS NULL RETURNING client_id`,
      [familyId, reason],
    );
    if (!rows.length) return false;
    const clientId = rows[0]!.client_id;
    await emitEvent(tx, { type: 'session.revoked', subject: `client:${clientId}`, actor, requestId, data: { clientId, sessionIds: [familyId], reason } });
    return true;
  });
}

/** Ends every session a client has and voids their unused sign-in codes (deactivation, secret reset, "sign out everywhere"). */
export async function revokeAllForClient(q: Queryable, clientId: string, reason: string, actor: Actor = ACCESS_CONTROL_ACTOR, requestId?: string | null): Promise<number> {
  return inTx(q, async (tx) => {
    const { rows } = await tx.query<{ family_id: string }>(
      `UPDATE auth_sessions SET revoked_at = now(), revoke_reason = $2
        WHERE client_id = $1 AND revoked_at IS NULL RETURNING family_id`,
      [clientId, reason],
    );
    await tx.query('UPDATE sign_in_codes SET expires_at = LEAST(expires_at, now()) WHERE client_id = $1 AND used_at IS NULL', [clientId]);
    const ids = [...new Set(rows.map((r) => r.family_id))];
    if (ids.length) await emitEvent(tx, { type: 'session.revoked', subject: `client:${clientId}`, actor, requestId, data: { clientId, sessionIds: ids, reason } });
    return ids.length;
  });
}

export interface SessionView {
  id: string;
  clientId: string;
  deviceLabel: string | null;
  method: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  current: boolean;
}

/** Live sessions (devices) of a client, most recently used first. */
export async function listSessions(q: Queryable, clientId: string, currentId: string | null = null): Promise<SessionView[]> {
  const { rows } = await q.query<{ family_id: string; client_id: string; device_label: string | null; auth_method: string; started_at: Date; created_at: Date; expires_at: Date }>(
    `SELECT s.family_id, s.client_id, s.device_label, s.auth_method, s.created_at, s.expires_at,
            (SELECT min(f.created_at) FROM auth_sessions f WHERE f.family_id = s.family_id) AS started_at
       FROM auth_sessions s
      WHERE s.client_id = $1 AND s.revoked_at IS NULL AND s.replaced_by IS NULL AND s.expires_at > now()
      ORDER BY s.created_at DESC`,
    [clientId],
  );
  return rows.map((r) => ({
    id: r.family_id,
    clientId: r.client_id,
    deviceLabel: r.device_label,
    method: r.auth_method,
    createdAt: r.started_at.toISOString(),
    lastUsedAt: r.created_at.toISOString(), // the live token was issued at the last refresh
    expiresAt: r.expires_at.toISOString(),
    current: r.family_id === currentId,
  }));
}

/** The client a live session belongs to, or null. */
async function liveSessionOwner(q: Queryable, familyId: string): Promise<string | null> {
  const { rows } = await q.query<{ client_id: string }>(
    `SELECT client_id FROM auth_sessions WHERE family_id = $1 AND revoked_at IS NULL AND replaced_by IS NULL AND expires_at > now() LIMIT 1`,
    [familyId],
  );
  return rows[0]?.client_id ?? null;
}

/** "Chrome on Android" from a User-Agent, as a default device name. */
export function deviceFromUserAgent(ua: string | undefined): string | null {
  if (!ua) return null;
  const os = /iPhone|iPad/.test(ua) ? (ua.includes('iPad') ? 'iPad' : 'iPhone') : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : null;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null;
  if (!os && !browser) return null;
  return [browser, os].filter(Boolean).join(' on ');
}

// ---------------------------------------------------------------------------
// Rate limiting for the code and refresh grants (per server process)
// ---------------------------------------------------------------------------

/** Fixed-window counter: returns 0 when allowed, else seconds until the key may try again. */
export function rateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, { start: number; count: number }>();
  return (key: string): number => {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
    const h = hits.get(key);
    if (!h || now - h.start >= windowMs) {
      hits.set(key, { start: now, count: 1 });
      return 0;
    }
    if (h.count >= limit) return Math.ceil((h.start + windowMs - now) / 1000);
    h.count++;
    return 0;
  };
}
/** Code attempts per IP address per 15 minutes. Each code also locks after 5 wrong tries. */
export const CODE_GRANT_LIMIT = 30;
/** Refreshes per IP address per 15 minutes (a device refreshes about once an hour). */
export const REFRESH_GRANT_LIMIT = 300;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const Session = Type.Object({
  id: Type.String({ description: 'Session id: one signed-in device' }),
  clientId: Type.String(),
  deviceLabel: Nullable(Type.String()),
  method: Type.String({ description: 'How the device signed in: sign_in_code, client_credentials (later: oidc)' }),
  createdAt: Type.String({ format: 'date-time' }),
  lastUsedAt: Type.String({ format: 'date-time', description: 'Last refresh' }),
  expiresAt: Type.String({ format: 'date-time' }),
  current: Type.Boolean({ description: 'This is the session of the token making the request' }),
});

/** Person sign-in sessions (refresh tokens, sign-in codes, devices). The grants themselves live on POST /oauth/token. */
export async function sessionRoutes(appBase: FastifyInstance): Promise<void> {
  const app = appBase.withTypeProvider<TypeBoxTypeProvider>();
  const admin = { preHandler: app.requireScope('admin:clients') };
  const signedIn = { preHandler: app.requireScope() };
  const Id = Type.Object({ id: Type.String() });

  app.post('/clients/:id/sign-in-codes', {
    ...admin,
    schema: {
      tags: ['auth'], summary: 'Issue a one-time sign-in code for a person (returned once)',
      description: `The code is valid for ${CODE_TTL_HOURS} hours, works once and locks after ${CODE_MAX_ATTEMPTS} wrong tries. `
        + `Redeem it at POST /oauth/token with grant_type=${SIGN_IN_CODE_GRANT}. A new code replaces any unused earlier one.`,
      params: Id,
      response: {
        201: Type.Object({ code: Type.String({ examples: ['K7QF-M2XR'] }), link: Type.String({ description: 'Path of the sign-in page with the code filled in' }), clientId: Type.String(), expiresAt: Type.String({ format: 'date-time' }) }),
        ...errorResponses(400, 401, 403, 404, 409),
      },
    },
  }, async (req, reply) => {
    const r = await createSignInCode(app.db, app.config.tokenSecret, req.params.id, actorOf(req.principal!), req.id);
    if (!r) throw notFound('Client');
    return reply.code(201).send(r);
  });

  app.get('/clients/:id/sessions', {
    ...admin,
    schema: { tags: ['auth'], summary: "A person's signed-in devices", params: Id, response: { 200: Type.Object({ items: Type.Array(Session) }), ...errorResponses(401, 403, 404) } },
  }, async (req) => {
    const { rowCount } = await app.db.query('SELECT 1 FROM api_clients WHERE id = $1', [req.params.id]);
    if (!rowCount) throw notFound('Client');
    return { items: await listSessions(app.db, req.params.id, req.sessionId) };
  });

  app.delete('/clients/:id/sessions', {
    ...admin,
    schema: { tags: ['auth'], summary: 'Sign a person out everywhere', description: 'Ends every session and voids unused sign-in codes. Their secret still works.', params: Id, response: { 200: Type.Object({ revoked: Type.Integer() }), ...errorResponses(401, 403, 404) } },
  }, async (req) => {
    const { rowCount } = await app.db.query('SELECT 1 FROM api_clients WHERE id = $1', [req.params.id]);
    if (!rowCount) throw notFound('Client');
    return { revoked: await revokeAllForClient(app.db, req.params.id, 'signed_out_everywhere', actorOf(req.principal!), req.id) };
  });

  app.get('/me/sessions', {
    ...signedIn,
    schema: { tags: ['auth'], summary: 'My signed-in devices', response: { 200: Type.Object({ items: Type.Array(Session) }), ...errorResponses(401) } },
  }, async (req) => ({ items: await listSessions(app.db, req.principal!.clientId, req.sessionId) }));

  app.delete('/me/sessions/current', {
    ...signedIn,
    schema: { tags: ['auth'], summary: 'Sign out this device', description: 'Ends the session the access token belongs to; the access token stops working too. No-op for tokens without a session.', response: { 204: Type.Null(), ...errorResponses(401) } },
  }, async (req, reply) => {
    if (req.sessionId) await revokeFamily(app.db, req.sessionId, 'signed_out', actorOf(req.principal!), req.id);
    return reply.code(204).send(null);
  });

  app.delete('/sessions/:id', {
    ...signedIn,
    schema: { tags: ['auth'], summary: 'Sign out a device', description: 'Your own sessions, or anyone\'s with admin:clients.', params: Id, response: { 204: Type.Null(), ...errorResponses(401, 404) } },
  }, async (req, reply) => {
    const p = req.principal!;
    const owner = await liveSessionOwner(app.db, req.params.id);
    if (!owner || (owner !== p.clientId && !p.scopes.includes('admin:clients'))) throw notFound('Session');
    await revokeFamily(app.db, req.params.id, owner === p.clientId ? 'signed_out' : 'revoked_by_admin', actorOf(p), req.id);
    return reply.code(204).send(null);
  });
}

