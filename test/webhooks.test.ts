import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { defaultWorkerOptions, type WorkerOptions } from './workers.js';
import { deliverOnce, relayOnce } from './workers.js';
import { verify } from '../scripts/lib/signing.js';

// Receiver port must stay inside the project's 57000-57500 range.
const RECEIVER_PORT = 57101;

interface Received {
  path: string;
  headers: Record<string, string | undefined>;
  body: string;
}

describe('webhooks', () => {
  let env: TestEnv;
  let admin: Caller;
  let server: Server;
  const received: Received[] = [];
  let failing = true;
  const fast: WorkerOptions = { ...defaultWorkerOptions, maxAttempts: 2, backoffSeconds: () => 0, requestTimeoutMs: 2000 };
  const drain = async () => {
    while ((await relayOnce(env, 100)) > 0);
    while ((await deliverOnce(env, fast)) > 0);
  };

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, headers: req.headers as Record<string, string>, body });
        res.statusCode = req.url === '/flaky' && failing ? 500 : 204;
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

  it('delivers matching events as signed CloudEvents', async () => {
    const sub = await admin.req('POST', '/webhooks', { name: 'billing', url: `http://127.0.0.1:${RECEIVER_PORT}/ok`, eventTypes: ['job.*'] });
    expect(sub.statusCode).toBe(201);
    const { secret, id: subId } = sub.json();
    expect(secret).toMatch(/^whsec_/);
    expect((await admin.req('GET', '/webhooks')).json().items[0]).not.toHaveProperty('secret');

    // fiber_cut creates a task on creation: task.* must not be delivered to a job.* subscriber.
    const job = (await admin.req('POST', '/jobs', { jobType: 'fiber_cut', title: 'cut', location: point() })).json();
    await drain();

    // The workflow's notify action on creation adds job.notified, which job.* also matches.
    const mine = received.filter((r) => r.path === '/ok');
    expect(mine.map((m) => JSON.parse(m.body).type)).toEqual(['job.created', 'job.notified']);
    const msg = mine[0]!;
    expect(msg.headers['content-type']).toBe('application/cloudevents+json');
    expect(verify(secret, msg.headers, msg.body)).toBe(true);
    expect(verify(secret, msg.headers, msg.body.replace('cut', 'CUT'))).toBe(false);
    const event = JSON.parse(msg.body);
    expect(event).toMatchObject({ specversion: '1.0', type: 'job.created', subject: job.id, data: { job: { id: job.id, number: job.number } } });
    expect(msg.headers['webhook-id']).toBe(event.id);

    const deliveries = (await admin.req('GET', `/webhooks/${subId}/deliveries`)).json().items;
    expect(deliveries).toHaveLength(2);
    expect(deliveries.at(-1)).toMatchObject({ status: 'delivered', attempts: 1, lastStatusCode: 204, eventType: 'job.created' });
  });

  it('retries failures, marks them dead, and can redeliver', async () => {
    const sub = (await admin.req('POST', '/webhooks', { name: 'flaky', url: `http://127.0.0.1:${RECEIVER_PORT}/flaky`, eventTypes: ['job.created'] })).json();
    await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'retry me' });
    await drain();

    const flakyHits = () => received.filter((r) => r.path === '/flaky').length;
    expect(flakyHits()).toBe(2); // maxAttempts
    let d = (await admin.req('GET', `/webhooks/${sub.id}/deliveries`)).json().items[0];
    expect(d).toMatchObject({ status: 'dead', attempts: 2, lastStatusCode: 500, lastError: expect.stringMatching(/^HTTP 500 Internal Server Error/) });

    failing = false;
    const requeued = await admin.req('POST', `/webhooks/${sub.id}/redeliver`, { allDead: true });
    expect(requeued.json()).toEqual({ requeued: 1 });
    await drain();
    d = (await admin.req('GET', `/webhooks/${sub.id}/deliveries`)).json().items[0];
    expect(d).toMatchObject({ status: 'delivered', attempts: 1 });
    // The same event id is reused across retries so receivers can de-duplicate.
    const ids = received.filter((r) => r.path === '/flaky').map((r) => r.headers['webhook-id']);
    expect(new Set(ids).size).toBe(1);
  });

  it('inactive subscriptions receive nothing; unreachable hosts are retried, not fatal', async () => {
    const off = (await admin.req('POST', '/webhooks', { name: 'off', url: `http://127.0.0.1:${RECEIVER_PORT}/off`, eventTypes: ['*'] })).json();
    await admin.req('PATCH', `/webhooks/${off.id}`, { active: false });
    const down = (await admin.req('POST', '/webhooks', { name: 'down', url: 'http://127.0.0.1:57499/none', eventTypes: ['job.created'] })).json();
    await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'quiet' });
    await drain();
    expect(received.filter((r) => r.path === '/off')).toHaveLength(0);
    const d = (await admin.req('GET', `/webhooks/${down.id}/deliveries`)).json().items[0];
    expect(d.status).toBe('dead');
    expect(d.lastStatusCode).toBeNull();
    expect(d.lastError).toBeTruthy();
  });
});
