import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { sign, verify } from '../scripts/lib/signing.js';
import { defaultWorkerOptions, deliverOnce, relayOnce, type WorkerOptions } from './workers.js';

// Receiver port must stay inside the project's 57000-57500 range.
const RECEIVER_PORT = 57194;

interface Received { path: string; headers: Record<string, string | undefined>; body: string }

describe('HMAC signing secrets are stored sealed', () => {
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

  const push = (key: string, secret: string) => {
    const body = JSON.stringify({ type: 'ping', timestamp: new Date().toISOString(), data: {} });
    const id = `msg_${randomUUID()}`;
    const ts = Math.floor(Date.now() / 1000);
    return env.app.inject({
      method: 'POST', url: `/integrations/${key}/inbound`, payload: body,
      headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secret, id, ts, body) },
    });
  };

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, headers: req.headers as Record<string, string>, body });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(RECEIVER_PORT, '127.0.0.1', r));
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await env.close();
  });

  it('seals the inbound secret, still verifies signed pushes and refuses wrongly signed ones', async () => {
    const res = await admin.req('PUT', '/integrations/sealed', { adapter: 'generic', name: 'Sealed' });
    expect(res.statusCode).toBe(201);
    const secret: string = res.json().inboundSecret;
    expect(secret).toMatch(/^whsec_/);
    const { rows } = await env.db.query("SELECT inbound_secret FROM integrations WHERE key = 'sealed'");
    expect(rows[0].inbound_secret).toMatch(/^enc:v1:/);
    expect(rows[0].inbound_secret).not.toContain(secret);

    expect((await push('sealed', secret)).statusCode).not.toBe(401);
    expect((await push('sealed', 'whsec_d3Jvbmd3cm9uZ3dyb25n')).statusCode).toBe(401);

    // Rotation seals the new secret and retires the old one.
    const rotated = (await admin.req('POST', '/integrations/sealed/rotate-secret')).json().inboundSecret;
    const after = await env.db.query("SELECT inbound_secret FROM integrations WHERE key = 'sealed'");
    expect(after.rows[0].inbound_secret).toMatch(/^enc:v1:/);
    expect(after.rows[0].inbound_secret).not.toContain(rotated);
    expect((await push('sealed', secret)).statusCode).toBe(401);
    expect((await push('sealed', rotated)).statusCode).not.toBe(401);
  });

  it('seals the outbound signing secret and delivers with a signature that verifies', async () => {
    const res = await admin.req('POST', '/webhooks', { name: 'Signed', url: `${base}/signed`, eventTypes: ['webhook.test'] });
    expect(res.statusCode).toBe(201);
    const { id, secret } = res.json();
    const { rows } = await env.db.query('SELECT secret FROM webhook_subscriptions WHERE id = $1', [id]);
    expect(rows[0].secret).toMatch(/^enc:v1:/);
    expect(rows[0].secret).not.toContain(secret);

    const test = await admin.req('POST', `/webhooks/${id}/test`);
    expect(test.json()).toMatchObject({ ok: true, status: 200 });
    const got = received.filter((r) => r.path === '/signed');
    expect(got).toHaveLength(1);
    expect(verify(secret, got[0]!.headers, got[0]!.body)).toBe(true);
  });

  it('delivers through the worker with a valid signature', async () => {
    const res = await admin.req('POST', '/webhooks', { name: 'Worker', url: `${base}/worker`, eventTypes: ['job.created'] });
    const { secret } = res.json();
    await pump();
    await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop at Elm', location: { type: 'Point', coordinates: [-97.74, 30.27] }, address: { line1: '5 Elm St', city: 'Austin' } });
    await pump();
    const got = received.filter((r) => r.path === '/worker');
    expect(got.length).toBeGreaterThan(0);
    const r = got[0]!;
    expect(verify(secret, r.headers, r.body)).toBe(true);
  });

  it('keeps working with secrets that an older version stored in plain text', async () => {
    // Inbound.
    const client = (await admin.req('POST', '/clients', { name: 'integration:plain', role: 'service', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] })).json();
    const plainIn = 'whsec_cGxhaW5pbmJvdW5kcGxhaW4=';
    await env.db.query(`INSERT INTO integrations (key, adapter, name, client_id, inbound_secret) VALUES ('plainint', 'generic', 'Plain', $1, $2)`, [client.client?.id ?? client.id, plainIn]);
    expect((await push('plainint', plainIn)).statusCode).not.toBe(401);
    expect((await push('plainint', 'whsec_d3Jvbmd3cm9uZ3dyb25n')).statusCode).toBe(401);

    // Outbound.
    const sub = (await admin.req('POST', '/webhooks', { name: 'Plain out', url: `${base}/plain`, eventTypes: ['webhook.test'] })).json();
    const plainOut = 'whsec_cGxhaW5vdXRib3VuZHBsYWlu';
    await env.db.query('UPDATE webhook_subscriptions SET secret = $2 WHERE id = $1', [sub.id, plainOut]);
    expect((await admin.req('POST', `/webhooks/${sub.id}/test`)).json()).toMatchObject({ ok: true });
    const got = received.filter((r) => r.path === '/plain');
    expect(got).toHaveLength(1);
    expect(verify(plainOut, got[0]!.headers, got[0]!.body)).toBe(true);
  });
});
