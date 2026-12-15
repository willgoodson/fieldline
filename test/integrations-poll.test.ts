import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, setupTestEnv, type Caller, type TestEnv } from './helpers.js';

// Pull mode: an inbound integration that checks a URL. A local server stands in for a system that can only list its
// orders; each new item runs through the same mapping and message log as a pushed message.
const SOURCE_PORT = 57191;
const CLOSED_PORT = 57192; // nothing listens here
const SOURCE = `http://127.0.0.1:${SOURCE_PORT}`;

describe('inbound integrations that check a URL', () => {
  let env: TestEnv;
  let admin: Caller;
  let server: Server;
  const requests: { path: string; headers: IncomingHttpHeaders }[] = [];
  let orders: { id: string; updated_at: string; street: string; status?: string }[] = [];
  let csv = '';

  const mapping = {
    settings: { system: 'shop', jobType: 'drop_install' },
    messages: [{
      type: 'order.changed', description: 'An order was created or changed in the shop.',
      fields: [{ path: 'id', type: 'string', required: true }, { path: 'street', type: 'string', required: true }],
      steps: [{
        op: 'upsertJob', as: 'upsert', externalId: 'data.id', jobType: 'settings.jobType',
        set: { title: '"Install for " + data.street', address: '{line1: data.street, city: "Austin"}', location: '{type: "Point", coordinates: [-97.74, 30.27]}' },
      }],
      result: { action: 'upsert.created ? "created" : "updated"', number: 'job.number' },
    }, {
      type: 'order.cancelled', fields: [{ path: 'id', type: 'string', required: true }],
      steps: [{ op: 'stop', status: 'ignored', reason: '"cancelled orders are not field work"' }],
    }],
  };
  const poll = (extra: Record<string, unknown> = {}) => ({
    url: `${SOURCE}/orders`, intervalMinutes: 5, format: 'json', itemsPath: 'data.orders',
    messageId: 'item.id + ":" + item.updated_at', typeExpr: 'item.status == "cancelled" ? "order.cancelled" : "order.changed"', ...extra,
  });
  const jobs = async () => (await env.db.query(`SELECT j.title FROM jobs j JOIN job_external_refs r ON r.job_id = j.id WHERE r.system = 'shop' ORDER BY j.title`)).rows.map((r) => r.title as string);

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    server = createServer((req, res) => {
      requests.push({ path: req.url!, headers: req.headers });
      if (req.url === '/orders') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { orders }, meta: { page: 1 } }));
      else if (req.url === '/orders.csv') res.writeHead(200, { 'content-type': 'text/csv' }).end(csv);
      else if (req.url === '/broken') res.writeHead(500, { 'content-type': 'text/html' }).end('<html><body><h1>Internal error</h1><p>database is down</p></body></html>');
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(SOURCE_PORT, '127.0.0.1', r));
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await env.close();
  });

  it('creates a polling integration with a credential that is never shown again', async () => {
    const res = await admin.req('PUT', '/integrations/shop', {
      adapter: 'generic', name: 'Shop orders', mode: 'poll', config: mapping,
      poll: poll({ headers: { 'X-Shop-Account': 'north' }, auth: { kind: 'bearer', token: 'shop-token-123' } }),
    });
    expect(res.statusCode).toBe(201);
    const integ = res.json().integration;
    expect(integ.mode).toBe('poll');
    expect(integ.poll).toMatchObject({ url: `${SOURCE}/orders`, intervalMinutes: 5, itemsPath: 'data.orders', headers: { 'X-Shop-Account': 'north' }, auth: { kind: 'bearer', token: '********' } });
    expect(integ.pollStatus).toMatchObject({ lastAt: null, status: null, failures: 0 });
    expect(integ.pollStatus.nextAt).toBeTruthy();
    expect(res.body).not.toContain('shop-token-123');
    const list = await admin.req('GET', '/integrations');
    expect(list.body).not.toContain('shop-token-123');
    expect(list.json().items.find((i: { key: string }) => i.key === 'shop').poll.auth).toEqual({ kind: 'bearer', token: '********' });
    // Stored encrypted.
    const { rows } = await env.db.query(`SELECT poll::text AS poll, poll_auth_sealed FROM integrations WHERE key = 'shop'`);
    expect(rows[0].poll).not.toContain('shop-token-123');
    expect(rows[0].poll_auth_sealed).toMatch(/^enc:v1:/);
  });

  it('checks the URL now: each new item runs through the mapping, with the credential sent', async () => {
    orders = [
      { id: 'A-1', updated_at: '2026-12-01T10:00:00Z', street: '12 Birch Rd' },
      { id: 'A-2', updated_at: '2026-12-01T11:00:00Z', street: '4 Elm St' },
      { id: 'A-3', updated_at: '2026-12-01T12:00:00Z', street: '9 Oak Ave', status: 'cancelled' },
    ];
    requests.length = 0;
    const res = await admin.req('POST', '/integrations/shop/poll-now');
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toMatchObject({ status: 'ok', error: null, counts: { fetched: 3, new: 3, seen: 0, processed: 2, ignored: 1, failed: 0, skipped: 0 } });
    expect(out.messages.map((m: { messageId: string; type: string }) => `${m.messageId} ${m.type}`)).toEqual([
      'A-1:2026-12-01T10:00:00Z order.changed', 'A-2:2026-12-01T11:00:00Z order.changed', 'A-3:2026-12-01T12:00:00Z order.cancelled']);
    expect(out.messages[0]).toMatchObject({ status: 'processed', result: { action: 'created' }, reference: 'A-1', jobNumber: expect.any(String) });
    expect(await jobs()).toEqual(['Install for 12 Birch Rd', 'Install for 4 Elm St']);
    // The bearer token and the extra header went with the request.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.authorization).toBe('Bearer shop-token-123');
    expect(requests[0]!.headers['x-shop-account']).toBe('north');
    // The check is recorded on the integration.
    const integ = (await admin.req('GET', '/integrations')).json().items.find((i: { key: string }) => i.key === 'shop');
    expect(integ.pollStatus).toMatchObject({ status: 'ok', error: null, failures: 0, running: false, counts: { processed: 2, ignored: 1 } });
    expect(new Date(integ.pollStatus.nextAt).getTime() - new Date(integ.pollStatus.lastAt).getTime()).toBeGreaterThan(4 * 60_000);
    // The items are in the message log, like pushed messages.
    const log = (await admin.req('GET', '/integrations/shop/messages')).json().items;
    expect(log).toHaveLength(3);
    expect(log.find((m: { messageId: string }) => m.messageId === 'A-1:2026-12-01T10:00:00Z').payload).toEqual({ type: 'order.changed', data: orders[0] });
  });

  it('skips items it has already seen, and runs a changed item with a new message id', async () => {
    let out = (await admin.req('POST', '/integrations/shop/poll-now')).json();
    expect(out).toMatchObject({ status: 'ok', counts: { fetched: 3, new: 0, seen: 3, processed: 0 } });
    expect(await jobs()).toEqual(['Install for 12 Birch Rd', 'Install for 4 Elm St']);

    orders[0] = { id: 'A-1', updated_at: '2026-12-02T09:00:00Z', street: '14 Birch Rd' };
    out = (await admin.req('POST', '/integrations/shop/poll-now')).json();
    expect(out).toMatchObject({ status: 'ok', counts: { fetched: 3, new: 1, seen: 2, processed: 1 } });
    expect(out.messages[0]).toMatchObject({ messageId: 'A-1:2026-12-02T09:00:00Z', status: 'processed', result: { action: 'updated' } });
    expect(await jobs()).toEqual(['Install for 14 Birch Rd', 'Install for 4 Elm St']);
    expect((await admin.req('GET', '/integrations/shop/messages')).json().items).toHaveLength(4);
  });

  it('replays a polled message like any other', async () => {
    const log = (await admin.req('GET', '/integrations/shop/messages')).json().items;
    const msg = log.find((m: { messageId: string }) => m.messageId === 'A-2:2026-12-01T11:00:00Z');
    const res = await admin.req('POST', `/integrations/shop/messages/${msg.id}/replay`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'processed', attempts: 2 });
  });

  it('previews a fetch with a dry run of each new item, without saving anything', async () => {
    orders.push({ id: 'A-4', updated_at: '2026-12-03T08:00:00Z', street: '1 Pine Ct' });
    const before = (await admin.req('GET', '/integrations/shop/messages')).json().items.length;
    const res = await admin.req('POST', '/integrations/shop/poll-preview', {});
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toMatchObject({ error: null, fetched: 4, new: 1, seen: 3 });
    const fresh = out.items.find((i: { seen: boolean }) => !i.seen);
    expect(fresh).toMatchObject({ messageId: 'A-4:2026-12-03T08:00:00Z', type: 'order.changed', data: { street: '1 Pine Ct' }, dryRun: { status: 'processed', matched: true } });
    expect(out.items.filter((i: { seen: boolean }) => i.seen).every((i: { dryRun: unknown }) => i.dryRun === null)).toBe(true);
    expect((await admin.req('GET', '/integrations/shop/messages')).json().items).toHaveLength(before);
    expect(await jobs()).not.toContain('Install for 1 Pine Ct');

    // Draft settings: the stored credential is used when the mask comes back.
    requests.length = 0;
    const draft = await admin.req('POST', '/integrations/shop/poll-preview', { poll: poll({ itemsPath: 'data.orderz', auth: { kind: 'bearer', token: '********' } }) });
    expect(draft.json().error).toBe('Items path data.orderz is not in the answer; lists found: data.orders.');
    expect(requests[0]!.headers.authorization).toBe('Bearer shop-token-123');
  });

  it('reads CSV', async () => {
    csv = 'id,updated_at,street\r\nC-1,1,"5 Cedar Ln, Unit 2"\r\n';
    const res = await admin.req('PUT', '/integrations/shop-csv', {
      adapter: 'generic', name: 'Shop CSV', mode: 'poll', config: mapping,
      poll: { url: `${SOURCE}/orders.csv`, format: 'csv', messageId: 'item.id + ":" + item.updated_at', type: 'order.changed', auth: { kind: 'basic', username: 'svc', password: 'pw' } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().integration.poll).toMatchObject({ format: 'csv', type: 'order.changed', intervalMinutes: 5, auth: { kind: 'basic', username: 'svc', password: '********' } });
    requests.length = 0;
    const out = (await admin.req('POST', '/integrations/shop-csv/poll-now')).json();
    expect(out).toMatchObject({ status: 'ok', counts: { fetched: 1, new: 1, processed: 1 } });
    expect(await jobs()).toContain('Install for 5 Cedar Ln, Unit 2');
    expect(requests[0]!.headers.authorization).toBe(`Basic ${Buffer.from('svc:pw').toString('base64')}`);
  });

  it('the background loop checks only the integrations that are due', async () => {
    csv += 'C-2,1,7 Aspen Way\r\n';
    const tick = async () => (await env.app.inject({ method: 'POST', url: '/_test/integrations/poll-due', payload: {} })).json().count as number;
    expect(await tick()).toBe(0); // both were just checked
    await env.db.query(`UPDATE integrations SET poll_next_at = now() - interval '1 minute' WHERE key = 'shop-csv'`);
    expect(await tick()).toBe(1);
    expect(await tick()).toBe(0);
    expect(await jobs()).toContain('Install for 7 Aspen Way');
    const integ = (await admin.req('GET', '/integrations')).json().items.find((i: { key: string }) => i.key === 'shop-csv');
    expect(integ.pollStatus).toMatchObject({ status: 'ok', counts: { fetched: 2, new: 1, seen: 1 } });
  });

  it('records a readable error when the URL fails, and backs off', async () => {
    let res = await admin.req('PUT', '/integrations/shop', { adapter: 'generic', name: 'Shop orders', poll: poll({ url: `${SOURCE}/broken` }) });
    expect(res.statusCode).toBe(200);
    // Settings left without auth keep the stored credential.
    expect(res.json().integration.poll.auth).toEqual({ kind: 'bearer', token: '********' });
    let out = (await admin.req('POST', '/integrations/shop/poll-now')).json();
    expect(out).toMatchObject({ status: 'failed', error: 'HTTP 500 Internal Server Error: Internal error database is down', counts: { fetched: 0 } });
    out = (await admin.req('POST', '/integrations/shop/poll-now')).json();
    const integ = (await admin.req('GET', '/integrations')).json().items.find((i: { key: string }) => i.key === 'shop');
    expect(integ.pollStatus).toMatchObject({ status: 'failed', error: 'HTTP 500 Internal Server Error: Internal error database is down', failures: 2 });
    // The second failure in a row waits twice the interval.
    expect(new Date(integ.pollStatus.nextAt).getTime() - new Date(integ.pollStatus.lastAt).getTime()).toBeGreaterThan(9 * 60_000);

    await admin.req('PUT', '/integrations/shop', { adapter: 'generic', name: 'Shop orders', poll: poll({ url: `http://127.0.0.1:${CLOSED_PORT}/orders` }) });
    out = (await admin.req('POST', '/integrations/shop/poll-now')).json();
    expect(out.status).toBe('failed');
    expect(out.error).toBe(`Connection refused by 127.0.0.1:${CLOSED_PORT}: nothing is listening on that port`);

    await admin.req('PUT', '/integrations/shop', { adapter: 'generic', name: 'Shop orders', poll: poll({ itemsPath: 'meta' }) });
    out = (await admin.req('POST', '/integrations/shop/poll-now')).json();
    expect(out.error).toBe('Items path meta is an object, not a list.');
  });

  it('checks the settings and refuses what cannot work', async () => {
    let res = await admin.req('PUT', '/integrations/bad', { adapter: 'generic', name: 'Bad', mode: 'poll' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'invalid_poll', details: { problems: [{ path: '/poll/url' }] } });
    res = await admin.req('PUT', '/integrations/bad', { adapter: 'generic', name: 'Bad', mode: 'poll', poll: { url: 'ftp://x', messageId: 'item.', headers: { Authorization: 'Bearer x' } } });
    expect(res.statusCode).toBe(422);
    const paths = res.json().details.problems.map((p: { path: string }) => p.path);
    expect(paths).toEqual(expect.arrayContaining(['/poll/url', '/poll/messageId', '/poll/type', '/poll/headers/Authorization']));
    res = await admin.req('PUT', '/integrations/bad', { adapter: 'generic', name: 'Bad', mode: 'poll', poll: { url: `${SOURCE}/orders`, messageId: 'item.id', type: 't', intervalMinutes: 0 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('validation_failed');
    // A push integration has nothing to check.
    expect((await admin.req('PUT', '/integrations/pushed', { adapter: 'generic', name: 'Pushed' })).json().integration).toMatchObject({ mode: 'push', poll: null, pollStatus: null });
    res = await admin.req('POST', '/integrations/pushed/poll-now');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('not_polling');
  });

  it('does not check an inactive integration, nor one being checked', async () => {
    await admin.req('PUT', '/integrations/shop', { adapter: 'generic', name: 'Shop orders', poll: poll() });
    await env.db.query(`UPDATE integrations SET poll_lease_until = now() + interval '1 minute' WHERE key = 'shop'`);
    let res = await admin.req('POST', '/integrations/shop/poll-now');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('poll_running');
    await env.db.query(`UPDATE integrations SET poll_lease_until = NULL WHERE key = 'shop'`);
    await admin.req('PUT', '/integrations/shop', { adapter: 'generic', name: 'Shop orders', active: false });
    res = await admin.req('POST', '/integrations/shop/poll-now');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('integration_inactive');
  });
});
