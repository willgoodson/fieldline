import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { defaultWorkerOptions } from './workers.js';
import { deliverOnce, relayOnce } from './workers.js';
import { verify } from '../scripts/lib/signing.js';

// Receiver ports must stay inside the project's 57000-57500 range; 57188 is left closed on purpose.
const RECEIVER_PORT = 57187;
const CLOSED_PORT = 57188;

interface Received { path: string; headers: Record<string, string | undefined>; body: string }

describe('POST /webhooks/{id}/test', () => {
  let env: TestEnv;
  let admin: Caller;
  let server: Server;
  const received: Received[] = [];
  const base = `http://127.0.0.1:${RECEIVER_PORT}`;
  const drain = async () => {
    while ((await relayOnce(env, 100)) > 0);
    while ((await deliverOnce(env, { ...defaultWorkerOptions, requestTimeoutMs: 2000 })) > 0);
  };

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, headers: req.headers as Record<string, string>, body });
        res.statusCode = req.url === '/broken' ? 503 : 204;
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(RECEIVER_PORT, '127.0.0.1', r));
    await drain(); // seed events predate the subscriptions below
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await env.close();
  });

  it('sends a signed webhook.test event, reports status and latency, and records the delivery', async () => {
    const sub = (await admin.req('POST', '/webhooks', { name: 'receiver', url: `${base}/ok`, eventTypes: ['job.completed'] })).json();
    const res = await admin.req('POST', `/webhooks/${sub.id}/test`);
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toMatchObject({ ok: true, status: 204 });
    expect(out.latencyMs).toBeGreaterThanOrEqual(0);
    expect(out.error).toBeUndefined();

    const got = received.filter((r) => r.path === '/ok');
    expect(got).toHaveLength(1);
    expect(verify(sub.secret, got[0]!.headers, got[0]!.body)).toBe(true);
    expect(got[0]!.headers['content-type']).toBe('application/cloudevents+json');
    const ce = JSON.parse(got[0]!.body);
    expect(ce).toMatchObject({ specversion: '1.0', type: 'webhook.test', id: out.eventId, data: { subscriptionId: sub.id } });
    expect(got[0]!.headers['webhook-id']).toBe(out.eventId);

    const { items } = (await admin.req('GET', `/webhooks/${sub.id}/deliveries`)).json();
    expect(items).toEqual([expect.objectContaining({ id: out.deliveryId, eventType: 'webhook.test', status: 'delivered', attempts: 1, lastStatusCode: 204 })]);
  });

  it('is never fanned out to other subscriptions, even ones taking every event', async () => {
    const everything = (await admin.req('POST', '/webhooks', { name: 'all', url: `${base}/all`, eventTypes: ['*'] })).json();
    const other = (await admin.req('POST', '/webhooks', { name: 'other', url: `${base}/other`, eventTypes: ['webhook.*'] })).json();
    const before = received.length;
    expect((await admin.req('POST', `/webhooks/${other.id}/test`)).json()).toMatchObject({ ok: true });
    await drain();
    const after = received.slice(before);
    expect(after.map((r) => r.path)).toEqual(['/other']);
    expect((await admin.req('GET', `/webhooks/${everything.id}/deliveries`)).json().items).toEqual([]);
  });

  it('reports a receiver error or an unreachable URL, records it as dead, and does not retry it', async () => {
    const broken = (await admin.req('POST', '/webhooks', { name: 'broken', url: `${base}/broken`, eventTypes: ['job.*'] })).json();
    const r1 = (await admin.req('POST', `/webhooks/${broken.id}/test`)).json();
    expect(r1).toMatchObject({ ok: false, status: 503, error: expect.stringMatching(/^HTTP 503 Service Unavailable/) });

    const closed = (await admin.req('POST', '/webhooks', { name: 'closed', url: `http://127.0.0.1:${CLOSED_PORT}/x`, eventTypes: ['job.*'] })).json();
    const r2 = (await admin.req('POST', `/webhooks/${closed.id}/test`)).json();
    expect(r2.ok).toBe(false);
    expect(r2.status).toBeNull();
    expect(r2.error).toMatch(/^Connection refused by 127.0.0.1:\d+/);

    // A paused subscription can still be tested.
    await admin.req('PATCH', `/webhooks/${broken.id}`, { active: false });
    expect((await admin.req('POST', `/webhooks/${broken.id}/test`)).statusCode).toBe(200);

    const { items } = (await admin.req('GET', `/webhooks/${closed.id}/deliveries`)).json();
    expect(items).toEqual([expect.objectContaining({ status: 'dead', attempts: 1, lastStatusCode: null })]);
    expect(await deliverOnce(env, defaultWorkerOptions)).toBe(0); // nothing pending: test sends are one-off
  });

  it('needs webhooks:manage, and only reaches subscriptions the caller can see', async () => {
    const sub = (await admin.req('POST', '/webhooks', { name: 'mine', url: `${base}/ok`, eventTypes: ['job.*'] })).json();
    const reader = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write'] });
    expect((await reader.req('POST', `/webhooks/${sub.id}/test`)).statusCode).toBe(403);
    const service = await caller(env, 'service', { scopes: ['webhooks:manage'] });
    expect((await service.req('POST', `/webhooks/${sub.id}/test`)).statusCode).toBe(404);
    expect((await admin.req('POST', '/webhooks/whk_nope/test')).statusCode).toBe(404);
  });
});
