import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
// Code attempts per IP address per 15 minutes (internal/auth CodeGrantLimit).
const CODE_GRANT_LIMIT = 30;
const CLIENT_FAILURE_LIMIT = 30;

const CODE_GRANT = 'urn:fieldline:sign-in-code';

let env: TestEnv;
let admin: Caller;

beforeAll(async () => {
  env = await setupTestEnv();
  admin = await caller(env, 'admin');
});
afterAll(async () => { await env.close(); });

const token = (payload: Record<string, unknown> | string, headers: Record<string, string> = {}) =>
  env.app.inject({ method: 'POST', url: '/oauth/token', payload: payload as never, headers });
const as = (accessToken: string) => (method: string, url: string, body?: unknown) =>
  env.app.inject({ method: method as never, url, payload: body as never, headers: { authorization: `Bearer ${accessToken}` } });

async function person(role = 'technician', scopes = ['jobs:read', 'jobs:write']) {
  const res = await admin.req('POST', '/clients', { name: `${role} person`, role, scopes });
  expect(res.statusCode).toBe(201);
  return res.json() as { client: { id: string }; secret: string };
}
async function code(clientId: string) {
  const res = await admin.req('POST', `/clients/${clientId}/sign-in-codes`);
  expect(res.statusCode).toBe(201);
  return res.json() as { code: string; link: string; expiresAt: string };
}
async function signInWithCode(clientId: string, device = 'Test phone') {
  const c = await code(clientId);
  const res = await token({ grant_type: CODE_GRANT, code: c.code, device_label: device });
  expect(res.statusCode).toBe(200);
  return res.json() as { access_token: string; refresh_token: string; refresh_expires_in: number; scope: string };
}
const refresh = (refreshToken: string) => token({ grant_type: 'refresh_token', refresh_token: refreshToken });
const eventsOf = async (type: string, clientId: string) =>
  (await env.db.query('SELECT data FROM events WHERE type = $1 AND subject = $2 ORDER BY seq', [type, `client:${clientId}`])).rows.map((r) => r.data);

describe('sign-in codes', () => {
  it('issues a readable one-time code with a link, valid for 24 hours, and stores only its hash', async () => {
    const p = await person();
    const c = await code(p.client.id);
    expect(c.code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(c.link).toBe(`/signin/#code=${c.code}`);
    const hours = (new Date(c.expiresAt).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    const stored = JSON.stringify((await env.db.query('SELECT * FROM sign_in_codes WHERE client_id = $1', [p.client.id])).rows);
    expect(stored).not.toContain(c.code.replace('-', ''));
    expect(await eventsOf('sign_in_code.created', p.client.id)).toEqual([{ clientId: p.client.id, expiresAt: c.expiresAt }]);
  });

  it('works once, gives a refresh token, and accepts lower case without the dash (form-encoded)', async () => {
    const p = await person();
    const c = await code(p.client.id);
    const form = `grant_type=${encodeURIComponent(CODE_GRANT)}&code=${c.code.replace('-', '').toLowerCase()}&device_label=Van+tablet`;
    const ok = await token(form, { 'content-type': 'application/x-www-form-urlencoded' });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.refresh_token).toMatch(/^rt_/);
    expect(body.refresh_expires_in).toBe(30 * 86_400);
    expect(body.scope).toBe('jobs:read jobs:write');
    expect((await as(body.access_token)('GET', '/me')).json().clientId).toBe(p.client.id);

    const again = await token({ grant_type: CODE_GRANT, code: c.code });
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe('invalid_grant');

    const devices = (await as(body.access_token)('GET', '/me/sessions')).json().items;
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ deviceLabel: 'Van tablet', method: 'sign_in_code', current: true });
    expect(await eventsOf('session.created', p.client.id)).toHaveLength(1);
  });

  it('refuses an expired code', async () => {
    const p = await person();
    const c = await code(p.client.id);
    await env.db.query("UPDATE sign_in_codes SET expires_at = now() - interval '1 second' WHERE client_id = $1", [p.client.id]);
    expect((await token({ grant_type: CODE_GRANT, code: c.code })).json().error).toBe('invalid_grant');
  });

  it('a new code replaces an unused earlier one', async () => {
    const p = await person();
    const first = await code(p.client.id);
    const second = await code(p.client.id);
    expect((await token({ grant_type: CODE_GRANT, code: first.code })).statusCode).toBe(400);
    expect((await token({ grant_type: CODE_GRANT, code: second.code })).statusCode).toBe(200);
  });

  it('is refused for an inactive client, a service, or a client that is deactivated after the code was issued', async () => {
    const p = await person();
    await admin.req('PATCH', `/clients/${p.client.id}`, { active: false });
    expect((await admin.req('POST', `/clients/${p.client.id}/sign-in-codes`)).json().code).toBe('client_inactive');

    const svc = (await admin.req('POST', '/clients', { name: 'billing', role: 'service', scopes: ['jobs:read'] })).json();
    expect((await admin.req('POST', `/clients/${svc.client.id}/sign-in-codes`)).json().code).toBe('not_a_person');
    expect((await admin.req('POST', '/clients/cli_nope/sign-in-codes')).statusCode).toBe(404);

    const q = await person();
    const c = await code(q.client.id);
    await admin.req('PATCH', `/clients/${q.client.id}`, { active: false });
    await admin.req('PATCH', `/clients/${q.client.id}`, { active: true });
    expect((await token({ grant_type: CODE_GRANT, code: c.code })).statusCode).toBe(400);
  });

  it('locks after 5 wrong tries, even for the right code', async () => {
    const p = await person();
    const c = await code(p.client.id);
    const [head, tail] = c.code.split('-') as [string, string];
    const wrongTail = tail === '2222' ? '3333' : '2222';
    for (let i = 0; i < 5; i++) {
      const res = await token({ grant_type: CODE_GRANT, code: `${head}-${wrongTail}` });
      expect(res.statusCode).toBe(400);
    }
    const right = await token({ grant_type: CODE_GRANT, code: c.code });
    expect(right.statusCode).toBe(400);
    expect(right.json().error_description).toMatch(/too many times/);
    expect((await env.db.query('SELECT attempts FROM sign_in_codes WHERE client_id = $1', [p.client.id])).rows[0].attempts).toBe(5);
  });

  it('only admins with admin:clients issue codes', async () => {
    const p = await person();
    const dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'admin:config'] });
    expect((await dispatcher.req('POST', `/clients/${p.client.id}/sign-in-codes`)).statusCode).toBe(403);
  });
});

describe('refresh tokens', () => {
  it('rotate: the new token works, the old one does not, and reusing an old one revokes the whole session', async () => {
    const p = await person();
    const first = await signInWithCode(p.client.id);
    const r1 = await refresh(first.refresh_token);
    expect(r1.statusCode).toBe(200);
    const second = r1.json();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const r2 = await refresh(second.refresh_token);
    expect(r2.statusCode).toBe(200);
    const third = r2.json();
    expect((await as(third.access_token)('GET', '/me')).statusCode).toBe(200);

    // Someone replays the first token: the session ends, the live token and its access token stop working.
    const replay = await refresh(first.refresh_token);
    expect(replay.statusCode).toBe(400);
    expect(replay.json().error).toBe('invalid_grant');
    expect((await refresh(third.refresh_token)).statusCode).toBe(400);
    expect((await as(third.access_token)('GET', '/me')).statusCode).toBe(401);
    expect((await eventsOf('session.revoked', p.client.id)).at(-1)).toMatchObject({ reason: 'refresh_token_reused' });
  });

  it('a retry with the previous token right after rotating (lost answer) is not treated as theft', async () => {
    const p = await person();
    const first = await signInWithCode(p.client.id);
    const lost = (await refresh(first.refresh_token)).json();
    const retry = await refresh(first.refresh_token);
    expect(retry.statusCode).toBe(200);
    expect((await refresh(retry.json().refresh_token)).statusCode).toBe(200);
    expect((await refresh(lost.refresh_token)).statusCode).toBe(400); // the unused replacement was superseded
  });

  it('slides the expiry forward and refuses an expired session', async () => {
    const p = await person();
    const s = await signInWithCode(p.client.id);
    await env.db.query("UPDATE auth_sessions SET expires_at = now() + interval '1 day' WHERE client_id = $1", [p.client.id]);
    const r = await refresh(s.refresh_token);
    expect(r.json().refresh_expires_in).toBe(30 * 86_400);
    const { rows } = await env.db.query('SELECT expires_at FROM auth_sessions WHERE client_id = $1 AND replaced_by IS NULL', [p.client.id]);
    expect(new Date(rows[0].expires_at).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);

    await env.db.query("UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE client_id = $1", [p.client.id]);
    expect((await refresh(r.json().refresh_token)).statusCode).toBe(400);
  });

  it('a refreshed token re-reads scopes from the client row, within what was asked for at sign-in', async () => {
    const p = await person('technician', ['jobs:read', 'jobs:write', 'jobs:transition']);
    const s = await signInWithCode(p.client.id);
    await admin.req('PATCH', `/clients/${p.client.id}`, { scopes: ['jobs:read'] });
    const r = (await refresh(s.refresh_token)).json();
    expect(r.scope).toBe('jobs:read');
    expect((await as(r.access_token)('GET', '/me')).json().scopes).toEqual(['jobs:read']);

    const narrowed = (await token({ grant_type: 'client_credentials', client_id: p.client.id, client_secret: p.secret, scope: 'jobs:read', issue_refresh: true })).json();
    await admin.req('PATCH', `/clients/${p.client.id}`, { scopes: ['jobs:read', 'jobs:write'] });
    expect((await refresh(narrowed.refresh_token)).json().scope).toBe('jobs:read');
  });

  it('client_credentials gives people a refresh token only with issue_refresh=true; services never get one', async () => {
    const p = await person('dispatcher', ['jobs:read']);
    const plain = (await token({ grant_type: 'client_credentials', client_id: p.client.id, client_secret: p.secret })).json();
    expect(plain.refresh_token).toBeUndefined();
    const form = `grant_type=client_credentials&client_id=${p.client.id}&client_secret=${encodeURIComponent(p.secret)}&issue_refresh=true`;
    const withRefresh = await token(form, { 'content-type': 'application/x-www-form-urlencoded' });
    expect(withRefresh.json().refresh_token).toMatch(/^rt_/);

    const svc = (await admin.req('POST', '/clients', { name: 'gis', role: 'service', scopes: ['jobs:read'] })).json();
    const res = await token({ grant_type: 'client_credentials', client_id: svc.client.id, client_secret: svc.secret, issue_refresh: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().refresh_token).toBeUndefined();
    expect(res.json().refresh_expires_in).toBeUndefined();
  });

  it('rejects unknown and missing refresh tokens', async () => {
    expect((await refresh('rt_nope')).json().error).toBe('invalid_grant');
    expect((await token({ grant_type: 'refresh_token' })).json().error).toBe('invalid_request');
  });
});

describe('revocation', () => {
  it('deactivating a person ends every session; reactivating does not bring them back', async () => {
    const p = await person();
    const a = await signInWithCode(p.client.id, 'Phone');
    const b = await signInWithCode(p.client.id, 'Tablet');
    expect((await admin.req('GET', `/clients/${p.client.id}/sessions`)).json().items).toHaveLength(2);
    await admin.req('PATCH', `/clients/${p.client.id}`, { active: false });
    await admin.req('PATCH', `/clients/${p.client.id}`, { active: true });
    expect((await refresh(a.refresh_token)).statusCode).toBe(400);
    expect((await refresh(b.refresh_token)).statusCode).toBe(400);
    expect((await as(a.access_token)('GET', '/me')).statusCode).toBe(401);
    expect((await admin.req('GET', `/clients/${p.client.id}/sessions`)).json().items).toEqual([]);
    expect((await eventsOf('session.revoked', p.client.id)).at(-1)).toMatchObject({ reason: 'client_deactivated' });
  });

  it('resetting a secret ends every session', async () => {
    const p = await person();
    const s = await signInWithCode(p.client.id);
    expect((await admin.req('POST', `/clients/${p.client.id}/secret`)).statusCode).toBe(200);
    expect((await refresh(s.refresh_token)).statusCode).toBe(400);
    expect((await as(s.access_token)('GET', '/me')).statusCode).toBe(401);
    expect((await eventsOf('session.revoked', p.client.id)).at(-1)).toMatchObject({ reason: 'secret_reset' });
  });

  it('DELETE /me/sessions/current signs out this device only', async () => {
    const p = await person();
    const a = await signInWithCode(p.client.id, 'Phone');
    const b = await signInWithCode(p.client.id, 'Tablet');
    expect((await as(a.access_token)('DELETE', '/me/sessions/current')).statusCode).toBe(204);
    expect((await as(a.access_token)('GET', '/me')).statusCode).toBe(401);
    expect((await refresh(a.refresh_token)).statusCode).toBe(400);
    const left = (await as(b.access_token)('GET', '/me/sessions')).json().items;
    expect(left.map((s: { deviceLabel: string }) => s.deviceLabel)).toEqual(['Tablet']);
    // A token without a session: nothing to end, still fine.
    expect((await admin.req('DELETE', '/me/sessions/current')).statusCode).toBe(204);
  });

  it('DELETE /sessions/:id: your own, or anyone\'s with admin:clients; others get 404', async () => {
    const p = await person();
    const q = await person();
    const mine = await signInWithCode(p.client.id, 'Mine');
    const theirs = await signInWithCode(q.client.id, 'Theirs');
    const theirId = (await as(theirs.access_token)('GET', '/me/sessions')).json().items[0].id;
    const myId = (await as(mine.access_token)('GET', '/me/sessions')).json().items[0].id;

    expect((await as(mine.access_token)('DELETE', `/sessions/${theirId}`)).statusCode).toBe(404);
    expect((await as(theirs.access_token)('GET', '/me')).statusCode).toBe(200);
    expect((await env.app.inject({ method: 'DELETE', url: `/sessions/${theirId}` })).statusCode).toBe(401);

    expect((await admin.req('DELETE', `/sessions/${theirId}`)).statusCode).toBe(204);
    expect((await as(theirs.access_token)('GET', '/me')).statusCode).toBe(401);
    expect((await eventsOf('session.revoked', q.client.id)).at(-1)).toMatchObject({ reason: 'revoked_by_admin', sessionIds: [theirId] });
    expect((await admin.req('DELETE', `/sessions/${theirId}`)).statusCode).toBe(404);

    expect((await as(mine.access_token)('DELETE', `/sessions/${myId}`)).statusCode).toBe(204);
    expect((await refresh(mine.refresh_token)).statusCode).toBe(400);
  });

  it('session lists and "sign out everywhere" need admin:clients', async () => {
    const p = await person();
    const s = await signInWithCode(p.client.id);
    const dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read'] });
    expect((await dispatcher.req('GET', `/clients/${p.client.id}/sessions`)).statusCode).toBe(403);
    expect((await dispatcher.req('DELETE', `/clients/${p.client.id}/sessions`)).statusCode).toBe(403);
    expect((await as(s.access_token)('GET', `/clients/${p.client.id}/sessions`)).statusCode).toBe(403);
    const items = (await admin.req('GET', `/clients/${p.client.id}/sessions`)).json().items;
    expect(items[0]).toMatchObject({ deviceLabel: 'Test phone', current: false });
    expect(items[0].createdAt).toBeTruthy();
    expect(items[0].lastUsedAt).toBeTruthy();
    expect((await admin.req('DELETE', `/clients/${p.client.id}/sessions`)).json()).toEqual({ revoked: 1 });
    expect((await refresh(s.refresh_token)).statusCode).toBe(400);
  });
});

describe('rate limiting', () => {
  it('limits code attempts per address', async () => {
    let status = 0;
    for (let i = 0; i <= CODE_GRANT_LIMIT && status !== 429; i++) {
      status = (await token({ grant_type: CODE_GRANT, code: 'ZZZZ-ZZZZ' })).statusCode;
    }
    expect(status).toBe(429);
  });

  it('counts only failed client credentials, then refuses the address', async () => {
    const svc = (await admin.req('POST', '/clients', { name: 'limit-check', role: 'service', scopes: ['jobs:read'] })).json();
    const good = () => token({ grant_type: 'client_credentials', client_id: svc.client.id, client_secret: svc.secret });
    const bad = () => token({ grant_type: 'client_credentials', client_id: svc.client.id, client_secret: 'wrong' });
    // Successes never count: well past the failure limit, a working integration keeps getting tokens.
    for (let i = 0; i < CLIENT_FAILURE_LIMIT + 5; i++) expect((await good()).statusCode).toBe(200);
    for (let i = 0; i < CLIENT_FAILURE_LIMIT; i++) expect((await bad()).statusCode).toBe(401);
    const blocked = await bad();
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Once the address is over the limit, correct credentials from it wait too.
    expect((await good()).statusCode).toBe(429);
  });
});
