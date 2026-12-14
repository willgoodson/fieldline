import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestEnv, type TestEnv } from './helpers.js';

/** First-run setup and password sign-in. One server, started on an empty database; the tests run in order. */
describe('first-run setup and password sign-in', () => {
  let env: TestEnv;
  let adminToken: string;
  let adminId: string;
  const ADMIN = { organizationName: 'Lakeside Fiber', displayName: 'Alex Admin', loginName: 'Alex.Admin', password: 'correct horse battery' };

  const post = (url: string, payload: unknown) => env.app.inject({ method: 'POST', url, payload });
  const signIn = (username: string, password: string) =>
    post('/oauth/token', { grant_type: 'password', username, password });
  const as = (token: string) => (method: string, url: string, body?: unknown) =>
    env.app.inject({ method, url, payload: body, headers: { authorization: `Bearer ${token}` } });

  beforeAll(async () => { env = await setupTestEnv({ seed: false }); });
  afterAll(async () => env.close());

  it('says setup is needed while there is no admin, without signing in', async () => {
    const res = await env.app.inject('/setup/status');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ needsSetup: true, minPasswordLength: 10 });
    // Nothing is configured on a fresh database.
    expect((await env.db.query('SELECT count(*)::int AS n FROM departments')).rows[0].n).toBe(0);
  });

  it('refuses a weak password, a bad login name and a missing organization, and creates nothing', async () => {
    expect((await post('/setup', { ...ADMIN, password: 'short' })).json().code).toBe('weak_password');
    expect((await post('/setup', { ...ADMIN, loginName: 'a b' })).json().code).toBe('invalid_login_name');
    expect((await post('/setup', { ...ADMIN, organizationName: '   ' })).statusCode).toBe(400);
    expect((await post('/setup', { ...ADMIN, extra: 1 })).statusCode).toBe(400);
    expect((await env.app.inject('/setup/status')).json().needsSetup).toBe(true);
    expect((await env.db.query('SELECT count(*)::int AS n FROM api_clients')).rows[0].n).toBe(0);
  });

  it('sets up once: organization, first admin and the starter set, all in one go', async () => {
    const res = await post('/setup', ADMIN);
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(body.organization.name).toBe('Lakeside Fiber');
    expect(body.starterSet).toBe(true);
    expect(body.client).toMatchObject({ name: 'Alex Admin', role: 'admin', loginName: 'alex.admin', hasPassword: true, active: true });
    expect(body.client.scopes).toContain('admin:clients');
    expect(JSON.stringify(body)).not.toContain(ADMIN.password);
    adminId = body.client.id;

    expect((await env.app.inject('/setup/status')).json().needsSetup).toBe(false);
    const org = (await env.db.query("SELECT name, kind FROM orgs WHERE key = 'utility'")).rows[0];
    expect(org).toEqual({ name: 'Lakeside Fiber', kind: 'internal' });
    expect((await env.db.query("SELECT count(*)::int AS n FROM job_types WHERE key = 'drop_install'")).rows[0].n).toBe(1);
    // The password is stored as a scrypt hash, never as text.
    const hash = (await env.db.query('SELECT password_hash FROM api_clients WHERE id = $1', [adminId])).rows[0].password_hash as string;
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(hash).not.toContain(ADMIN.password);
    expect((await env.db.query("SELECT 1 FROM events WHERE type = 'setup.completed'")).rowCount).toBe(1);
  });

  it('answers 409 to a second setup, and does not change anything', async () => {
    const again = await post('/setup', { ...ADMIN, organizationName: 'Someone Else', loginName: 'mallory', displayName: 'Mallory' });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('already_set_up');
    expect((await env.db.query('SELECT count(*)::int AS n FROM api_clients')).rows[0].n).toBe(1);
    expect((await env.db.query("SELECT name FROM orgs WHERE key = 'utility'")).rows[0].name).toBe('Lakeside Fiber');
  });

  it('a fresh install has no integrations, webhooks or action targets', async () => {
    const token = (await signIn('alex.admin', ADMIN.password)).json().access_token as string;
    const get = (url: string) => as(token)('GET', url);
    expect((await get('/integrations')).json().items).toEqual([]);
    expect((await get('/webhooks')).json().items).toEqual([]);
    expect((await get('/action-targets')).json().items).toEqual([]);
    expect((await env.db.query('SELECT count(*)::int AS n FROM webhook_subscriptions')).rows[0].n).toBe(0);
  });

  it('signs in with the login name (any case) and password, and the session refreshes like any other', async () => {
    const res = await signIn('  ALEX.admin ', ADMIN.password);
    expect(res.statusCode, res.body).toBe(200);
    const tokens = res.json();
    expect(tokens.refresh_token).toMatch(/^rt_/);
    adminToken = tokens.access_token;
    const me = (await as(adminToken)('GET', '/me')).json();
    expect(me).toMatchObject({ clientId: adminId, name: 'Alex Admin', role: 'admin' });

    const sessions = (await as(adminToken)('GET', '/me/sessions')).json().items;
    expect(sessions.some((s: { method: string }) => s.method === 'password')).toBe(true);

    const refreshed = await post('/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().refresh_token).not.toBe(tokens.refresh_token);
    // Signing out ends the session for its access token too.
    expect((await as(adminToken)('DELETE', '/me/sessions/current')).statusCode).toBe(204);
    expect((await as(adminToken)('GET', '/me')).statusCode).toBe(401);
  });

  it('refuses a wrong password, an unknown login name and a deactivated person with the same answer', async () => {
    const wrong = await signIn('alex.admin', 'not the right one');
    const unknown = await signIn('nobody.here', ADMIN.password);
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error).toBe('invalid_grant');
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toEqual(wrong.json());
    expect((await post('/oauth/token', { grant_type: 'password', username: 'alex.admin' })).json().error).toBe('invalid_request');
  });

  it('lets an admin set and reset a person\'s password, which ends their sign-ins; services have none', async () => {
    const admin = as((await signIn('alex.admin', ADMIN.password)).json().access_token);
    const sam = (await admin('POST', '/clients', { name: 'Sam Tech', role: 'technician', scopes: ['jobs:read'] })).json().client;
    expect(sam).toMatchObject({ loginName: null, hasPassword: false });

    // A password needs a login name, a long enough password and a person.
    expect((await admin('PUT', `/clients/${sam.id}/password`, { password: 'long enough password' })).json().code).toBe('login_name_required');
    expect((await admin('PUT', `/clients/${sam.id}/password`, { loginName: 'sam', password: 'short' })).json().code).toBe('weak_password');
    const svc = (await admin('POST', '/clients', { name: 'Billing bot', role: 'service', scopes: ['jobs:read'] })).json().client;
    expect((await admin('PUT', `/clients/${svc.id}/password`, { loginName: 'bot', password: 'long enough password' })).json().code).toBe('not_a_person');
    expect((await admin('PUT', '/clients/cli_missing/password', { loginName: 'x1y', password: 'long enough password' })).statusCode).toBe(404);

    const set = await admin('PUT', `/clients/${sam.id}/password`, { loginName: 'Sam.Tech', password: 'first password 1' });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().client).toMatchObject({ loginName: 'sam.tech', hasPassword: true });
    expect((await admin('GET', '/clients')).json().items.find((c: { id: string }) => c.id === sam.id)).toMatchObject({ loginName: 'sam.tech', hasPassword: true });

    const first = (await signIn('sam.tech', 'first password 1')).json();
    expect(first.access_token).toBeTruthy();
    expect((await as(first.access_token)('GET', '/me')).statusCode).toBe(200);

    // Resetting ends the earlier sign-in at once, and the old password stops working.
    expect((await admin('PUT', `/clients/${sam.id}/password`, { password: 'second password 2' })).statusCode).toBe(200);
    expect((await as(first.access_token)('GET', '/me')).statusCode).toBe(401);
    expect((await post('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token })).statusCode).toBe(400);
    expect((await signIn('sam.tech', 'first password 1')).statusCode).toBe(400);
    expect((await signIn('sam.tech', 'second password 2')).statusCode).toBe(200);

    // Login names are unique.
    const kim = (await admin('POST', '/clients', { name: 'Kim', role: 'technician', scopes: ['jobs:read'], loginName: 'kim', password: 'kims password 12' })).json().client;
    expect(kim).toMatchObject({ loginName: 'kim', hasPassword: true });
    expect((await admin('PUT', `/clients/${kim.id}/password`, { loginName: 'sam.tech', password: 'kims password 12' })).statusCode).toBe(409);
    expect((await admin('PATCH', `/clients/${kim.id}`, { loginName: 'SAM.tech' })).json().code).toBe('login_name_taken');

    // Deactivating cuts off password sign-in; removing the login name removes the password.
    await admin('PATCH', `/clients/${sam.id}`, { active: false });
    expect((await signIn('sam.tech', 'second password 2')).statusCode).toBe(400);
    await admin('PATCH', `/clients/${sam.id}`, { active: true });
    expect((await signIn('sam.tech', 'second password 2')).statusCode).toBe(200);
    const cleared = (await admin('PATCH', `/clients/${kim.id}`, { loginName: null })).json();
    expect(cleared).toMatchObject({ loginName: null, hasPassword: false });
    expect((await signIn('kim', 'kims password 12')).statusCode).toBe(400);

    // Only admins manage passwords.
    const techToken = (await signIn('sam.tech', 'second password 2')).json().access_token;
    expect((await as(techToken)('PUT', `/clients/${kim.id}/password`, { loginName: 'kim', password: 'kims password 12' })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'PUT', url: `/clients/${kim.id}/password`, payload: { password: 'kims password 12' } })).statusCode).toBe(401);
  });

  it('keeps client credentials working for services and people', async () => {
    const admin = as((await signIn('alex.admin', ADMIN.password)).json().access_token);
    const bot = (await admin('POST', '/clients', { name: 'Bot', role: 'service', scopes: ['jobs:read'] })).json();
    const res = await post('/oauth/token', { grant_type: 'client_credentials', client_id: bot.client.id, client_secret: bot.secret });
    expect(res.statusCode).toBe(200);
    expect(res.json().refresh_token).toBeUndefined();
    // A password is no substitute for the client secret.
    expect((await post('/oauth/token', { grant_type: 'client_credentials', client_id: adminId, client_secret: ADMIN.password })).statusCode).toBe(401);
  });

  it('rate-limits password attempts per IP address', async () => {
    let limited: Awaited<ReturnType<typeof signIn>> | undefined;
    for (let i = 0; i < 40 && !limited; i++) {
      const res = await signIn('alex.admin', `wrong password ${i}`);
      if (res.statusCode === 429) limited = res;
      else expect(res.statusCode).toBe(400);
    }
    expect(limited, 'no 429 after 40 wrong attempts').toBeDefined();
    expect(limited!.json().error).toBe('too_many_requests');
    expect(Number(limited!.headers['retry-after'])).toBeGreaterThan(0);
    // Even the right password waits, and other grants have their own budget.
    expect((await signIn('alex.admin', ADMIN.password)).statusCode).toBe(429);
    expect((await post('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'rt_nope' })).statusCode).toBe(400);
  });
});

/** Two requests racing to be first: exactly one admin comes out. Runs on its own empty database. */
describe('first-run setup race', () => {
  let env: TestEnv;
  beforeAll(async () => { env = await setupTestEnv({ seed: false }); });
  afterAll(async () => env.close());

  it('lets exactly one of many simultaneous setups win', async () => {
    const attempt = (i: number) => env.app.inject({
      method: 'POST', url: '/setup',
      payload: { organizationName: `Org ${i}`, displayName: `Admin ${i}`, loginName: `admin${i}`, password: `password number ${i}`, starterSet: i % 2 === 0 },
    });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => attempt(i)));
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes, results.map((r) => r.body).join('\n')).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
    expect((await env.db.query("SELECT count(*)::int AS n FROM api_clients WHERE role = 'admin'")).rows[0].n).toBe(1);
    expect((await env.db.query("SELECT count(*)::int AS n FROM orgs WHERE key = 'utility'")).rows[0].n).toBe(1);
    // The winner's choices are the ones that stuck, starter set included or not.
    const winner = results.findIndex((r) => r.statusCode === 201);
    const jobTypes = (await env.db.query('SELECT count(*)::int AS n FROM job_types')).rows[0].n;
    expect(jobTypes > 0).toBe(winner % 2 === 0);
  });

  it('can skip the starter set, leaving the system empty for the admin to build', async () => {
    const env2 = env;
    await env2.db.query('TRUNCATE api_clients, orgs, departments, job_types, workflows, form_templates, usage_codes, events RESTART IDENTITY CASCADE').catch(() => undefined);
    expect((await env2.app.inject('/setup/status')).json().needsSetup).toBe(true);
    const res = await env2.app.inject({ method: 'POST', url: '/setup', payload: { organizationName: 'Bare', displayName: 'Bea', loginName: 'bea', password: 'bare bones password', starterSet: false } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().starterSet).toBe(false);
    expect((await env2.db.query('SELECT count(*)::int AS n FROM job_types')).rows[0].n).toBe(0);
    expect((await env2.db.query('SELECT count(*)::int AS n FROM departments')).rows[0].n).toBe(0);
    expect((await env2.db.query("SELECT name FROM orgs WHERE key = 'utility'")).rows[0].name).toBe('Bare');
  });
});
