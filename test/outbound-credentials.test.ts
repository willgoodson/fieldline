import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { verify } from '../scripts/lib/signing.js';
import { defaultWorkerOptions, deliverOnce, relayOnce, type WorkerOptions } from './workers.js';

// Receiver port must stay inside the project's 57000-57500 range.
const RECEIVER_PORT = 57163;

const TOKEN = 'tok_live_9f8e7d6c5b4a1234';
const SID = 'AC_TEST_ACCOUNT_SID';
const AUTH_TOKEN = 'twilio-auth-token-5678';
const ROUTING_KEY = 'R0UTINGKEY000000000000000000abcd';

interface Received { path: string; headers: Record<string, string | undefined>; body: string }

describe('secret credentials for outbound webhooks and action targets', () => {
  let env: TestEnv;
  let admin: Caller;
  let server: Server;
  const received: Received[] = [];
  const base = `http://127.0.0.1:${RECEIVER_PORT}`;
  const fast: WorkerOptions = { ...defaultWorkerOptions, backoffSeconds: () => 0, requestTimeoutMs: 2000, maxAttempts: 1 };
  const pump = async () => {
    while ((await relayOnce(env, 100)) > 0);
    while ((await deliverOnce(env, fast)) > 0);
  };
  const preset = async (key: string) => (await admin.req('GET', '/webhooks/presets')).json().items.find((p: { key: string }) => p.key === key);
  const at = (path: string) => received.filter((r) => r.path === path);

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, headers: req.headers as Record<string, string>, body });
        // /echo plays a receiver that repeats the credential it was sent in its error answer.
        if (req.url === '/echo') res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'bad credentials', got: req.headers.authorization }));
        else res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(RECEIVER_PORT, '127.0.0.1', r));
    await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop at Oak', location: point(), address: { line1: '3 Oak St', city: 'Austin' } });
    await pump(); // seed and setup events predate the subscriptions below
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await env.close();
  });

  it('stores a bearer token sealed, reads it back masked, sends it to the receiver, and keeps it out of every answer', async () => {
    const rest = await preset('rest');
    expect(rest.credentials).toMatchObject({ type: 'bearer', required: true });
    const res = await admin.req('POST', '/webhooks', {
      name: 'REST API', url: `${base}/rest`, eventTypes: ['job.updated'], transform: 'template.v1', transformConfig: rest.transformConfig,
      auth: { type: 'bearer', token: TOKEN },
    });
    expect(res.statusCode).toBe(201);
    const sub = res.json();
    const masked = { type: 'bearer', name: 'Authorization', prefix: 'Bearer', last4: '1234', usernameLast4: null };
    expect(sub.auth).toEqual(masked);
    expect(res.body).not.toContain(TOKEN);

    const list = await admin.req('GET', '/webhooks');
    expect(list.json().items.find((s: { id: string }) => s.id === sub.id).auth).toEqual(masked);
    expect(list.body).not.toContain(TOKEN);

    // Stored encrypted, not in plain text.
    const { rows } = await env.db.query('SELECT auth, auth_sealed, transform_config FROM webhook_subscriptions WHERE id = $1', [sub.id]);
    expect(rows[0].auth_sealed).toMatch(/^enc:v1:/);
    expect(JSON.stringify(rows[0])).not.toContain(TOKEN);

    // A test send arrives with the header, still signed.
    const test = await admin.req('POST', `/webhooks/${sub.id}/test`);
    expect(test.json()).toMatchObject({ ok: true, status: 200 });
    expect(test.body).not.toContain(TOKEN);
    const got = at('/rest');
    expect(got).toHaveLength(1);
    expect(got[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(got[0]!.headers['content-type']).toBe('application/json');
    expect(verify(sub.secret, got[0]!.headers, got[0]!.body)).toBe(true);

    // So does a real delivery.
    const jobId = (await admin.req('GET', '/jobs')).json().items[0].id;
    const etag = (await admin.req('GET', `/jobs/${jobId}`)).headers.etag as string;
    await admin.req('PATCH', `/jobs/${jobId}`, { title: 'Drop at Oak St' }, { 'if-match': etag });
    await pump();
    expect(at('/rest')).toHaveLength(2);
    expect(at('/rest')[1]!.headers.authorization).toBe(`Bearer ${TOKEN}`);

    const deliveries = await admin.req('GET', `/webhooks/${sub.id}/deliveries`);
    expect(deliveries.json().items.map((d: { status: string }) => d.status)).toEqual(['delivered', 'delivered']);
    expect(deliveries.body).not.toContain(TOKEN);

    // Changing other settings keeps the credential; null removes it.
    const kept = (await admin.req('PATCH', `/webhooks/${sub.id}`, { name: 'REST API (prod)' })).json();
    expect(kept.auth).toEqual(masked);
    const removed = (await admin.req('PATCH', `/webhooks/${sub.id}`, { auth: null })).json();
    expect(removed.auth).toBeNull();
    await admin.req('POST', `/webhooks/${sub.id}/test`);
    expect(at('/rest').at(-1)!.headers.authorization).toBeUndefined();
  });

  it('never stores a credential a receiver echoes in its error, nor shows it in the delivery log', async () => {
    const sub = (await admin.req('POST', '/webhooks', {
      name: 'Echo', url: `${base}/echo`, eventTypes: ['job.updated'], auth: { type: 'header', name: 'Authorization', prefix: 'GenieKey', value: TOKEN },
    })).json();
    expect(sub.auth).toEqual({ type: 'header', name: 'Authorization', prefix: 'GenieKey', last4: '1234', usernameLast4: null });
    const test = await admin.req('POST', `/webhooks/${sub.id}/test`);
    expect(at('/echo').at(-1)!.headers.authorization).toBe(`GenieKey ${TOKEN}`);
    expect(test.json()).toMatchObject({ ok: false, status: 401, error: expect.stringContaining('bad credentials') });
    expect(test.body).not.toContain(TOKEN);
    const deliveries = await admin.req('GET', `/webhooks/${sub.id}/deliveries`);
    expect(deliveries.json().items[0]).toMatchObject({ status: 'dead', lastStatusCode: 401, lastError: expect.stringContaining('••••••') });
    expect(deliveries.body).not.toContain(TOKEN);
  });

  it('refuses an Authorization header in the plain-text template headers, and bad credentials', async () => {
    const plain = await admin.req('POST', '/webhooks', {
      name: 'plain', url: `${base}/plain`, eventTypes: ['job.*'], transform: 'template.v1', transformConfig: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    expect(plain.statusCode).toBe(400);
    expect(plain.json()).toMatchObject({ code: 'invalid_template', title: expect.stringContaining('credentials (auth)') });
    const target = await admin.req('PUT', '/action-targets/plain', { name: 'x', url: `${base}/x`, transform: 'template.v1', transformConfig: { headers: { authorization: 'k' } } });
    expect(target.statusCode).toBe(400);

    const missing = await admin.req('POST', '/webhooks', { name: 'x', url: `${base}/x`, eventTypes: ['job.*'], auth: { type: 'basic', username: 'u' } });
    expect(missing.json()).toMatchObject({ code: 'invalid_auth', title: expect.stringContaining('auth.password') });
    const unknown = await admin.req('POST', '/webhooks', { name: 'x', url: `${base}/x`, eventTypes: ['job.*'], auth: { type: 'oauth' } });
    expect(unknown.statusCode).toBe(400);
    const email = await admin.req('POST', '/webhooks', { name: 'x', url: 'mailto:a@example.com', eventTypes: ['job.*'], auth: { type: 'bearer', token: 't' } });
    expect(email.json()).toMatchObject({ code: 'invalid_auth' });
  });

  it('sends form fields with HTTP Basic auth (Twilio SMS) from an action target', async () => {
    const twilio = await preset('twilio-sms');
    const put = await admin.req('PUT', '/action-targets/sms', {
      name: 'On-call SMS', url: `${base}/2010-04-01/Accounts/${SID}/Messages.json`, transform: 'template.v1', transformConfig: twilio.transformConfig,
      auth: { type: 'basic', username: SID, password: AUTH_TOKEN },
    });
    expect(put.statusCode).toBe(201);
    expect(put.json().target.auth).toEqual({ type: 'basic', name: 'Authorization', prefix: 'Basic', last4: '5678', usernameLast4: SID.slice(-4) });
    expect(put.body).not.toContain(AUTH_TOKEN);
    expect((await admin.req('GET', '/action-targets')).body).not.toContain(AUTH_TOKEN);

    const test = (await admin.req('POST', `/webhooks/${put.json().target.subscriptionId}/test`)).json();
    expect(test).toMatchObject({ ok: true });
    const got = at(`/2010-04-01/Accounts/${SID}/Messages.json`)[0]!;
    expect(got.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(got.headers.authorization).toBe(`Basic ${Buffer.from(`${SID}:${AUTH_TOKEN}`).toString('base64')}`);
    const form = new URLSearchParams(got.body);
    expect(form.get('To')).toBe('+15551234567');
    expect(form.get('From')).toBe('+15557654321');
    expect(form.get('Body')).toContain('No action is needed');
    expect(test.payload).toBe(got.body);

    // Re-saving the target without auth keeps it.
    const again = await admin.req('PUT', '/action-targets/sms', { name: 'On-call SMS', url: put.json().target.url });
    expect(again.json().target.auth).toMatchObject({ type: 'basic', last4: '5678' });
  });

  it('puts a body secret (PagerDuty routing_key) only in what is sent, masked in what is shown', async () => {
    const pd = await preset('pagerduty');
    const sub = (await admin.req('POST', '/webhooks', {
      name: 'PagerDuty', url: `${base}/pd`, eventTypes: ['job.sla_breached'], transform: 'template.v1', transformConfig: pd.transformConfig,
      auth: { type: 'secret', value: ROUTING_KEY },
    })).json();
    expect(sub.auth).toMatchObject({ type: 'secret', name: null, last4: 'abcd' });
    const test = await admin.req('POST', `/webhooks/${sub.id}/test`);
    const sent = JSON.parse(at('/pd')[0]!.body);
    expect(sent).toMatchObject({ routing_key: ROUTING_KEY, event_action: 'trigger', payload: { source: 'Fieldline', severity: 'error' } });
    expect(at('/pd')[0]!.headers.authorization).toBeUndefined();
    expect(test.body).not.toContain(ROUTING_KEY);
    expect(JSON.parse(test.json().payload).routing_key).toBe('••••abcd');

    // A preview shows the credential's header masked, and never needs the secret.
    const preview = (await admin.req('POST', '/webhooks/preview', {
      url: `${base}/x`, eventTypes: ['job.*'], transform: 'template.v1', transformConfig: (await preset('opsgenie')).transformConfig,
      auth: { type: 'header', name: 'Authorization', prefix: 'GenieKey', last4: '1234' },
    })).json();
    expect(preview.headers).toEqual({ Authorization: 'GenieKey ••••1234' });
  });
});
