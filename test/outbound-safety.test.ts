import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { sign } from '../scripts/lib/signing.js';

// Outbound network safety: admin-supplied destinations never reach link-local addresses (cloud metadata), checked
// when the connection is made, with the reason in words. Loopback stays allowed by default (the other suites'
// receivers run on 127.0.0.1). Also: an integration that checks a URL refuses pushed messages.
const REDIRECTOR_PORT = 57193;
const REDIRECTOR = `http://127.0.0.1:${REDIRECTOR_PORT}`;
const METADATA = 'http://169.254.169.254/latest/meta-data/';
const BLOCKED = /^Blocked: 169\.254\.169\.254 is a link-local address \(cloud metadata\)\. Fieldline does not send to link-local addresses\.$/;

describe('outbound network safety', () => {
  let env: TestEnv;
  let admin: Caller;
  let server: Server;

  const mapping = {
    messages: [{ type: 'order.changed', steps: [{ op: 'stop', status: 'ignored', reason: '"test"' }] }],
  };
  const poll = (url: string) => ({ url, intervalMinutes: 5, format: 'json', messageId: 'item.id', type: 'order.changed' });

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    // A public-looking source that redirects to cloud metadata.
    server = createServer((req, res) => {
      if (req.url === '/to-metadata') res.writeHead(302, { location: METADATA }).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
    });
    await new Promise<void>((r) => server.listen(REDIRECTOR_PORT, '127.0.0.1', r));
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await env.close();
  });

  describe('webhooks', () => {
    it('refuses to save a URL whose host is a link-local IP literal (422), in words', async () => {
      for (const url of [METADATA, 'http://[::ffff:169.254.169.254]/', 'http://[fd00:ec2::254]/', 'http://0.0.0.0:57001/']) {
        const res = await admin.req('POST', '/webhooks', { name: 'meta', url, eventTypes: ['job.*'] });
        expect(res.statusCode, url).toBe(422);
        expect(res.json()).toMatchObject({ code: 'blocked_url', title: expect.stringMatching(/^Blocked: .* Fieldline does not send to /) });
      }
      // Loopback is allowed by default.
      const ok = await admin.req('POST', '/webhooks', { name: 'local', url: `${REDIRECTOR}/hook`, eventTypes: ['job.*'] });
      expect(ok.statusCode).toBe(201);
    });

    it('a webhook to http://169.254.169.254/ (saved before the check existed) fails with the readable cause', async () => {
      const sub = (await admin.req('POST', '/webhooks', { name: 'legacy', url: `${REDIRECTOR}/legacy`, eventTypes: ['job.*'] })).json();
      await env.db.query(`UPDATE webhook_subscriptions SET url = 'http://169.254.169.254/' WHERE id = $1`, [sub.id]);
      const res = await admin.req('POST', `/webhooks/${sub.id}/test`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: false, error: expect.stringMatching(BLOCKED) });
      const d = (await admin.req('GET', `/webhooks/${sub.id}/deliveries`)).json().items[0];
      expect(d.lastError).toMatch(BLOCKED);
    });

    it('refuses an action target on a link-local address', async () => {
      const res = await admin.req('PUT', '/action-targets/meta', { name: 'Meta', url: METADATA });
      expect(res.statusCode).toBe(422);
      expect(res.json().title).toMatch(BLOCKED);
    });
  });

  describe('inbound integrations that check a URL', () => {
    it('refuses to save a link-local IP literal as the URL to check', async () => {
      const res = await admin.req('PUT', '/integrations/meta', { adapter: 'generic', name: 'Meta', mode: 'poll', config: mapping, poll: poll(METADATA) });
      expect(res.statusCode).toBe(422);
      expect(res.json().details.problems).toEqual([expect.objectContaining({ path: '/poll/url', message: expect.stringMatching(BLOCKED) })]);
    });

    it('records the readable error when the URL leads to a link-local address (here by a redirect)', async () => {
      const res = await admin.req('PUT', '/integrations/redirected', { adapter: 'generic', name: 'Redirected', mode: 'poll', config: mapping, poll: poll(`${REDIRECTOR}/to-metadata`) });
      expect(res.statusCode).toBe(201);
      const out = (await admin.req('POST', '/integrations/redirected/poll-now')).json();
      expect(out.status).toBe('failed');
      expect(out.error).toMatch(/Blocked: 169\.254\.169\.254 is a link-local address \(cloud metadata\)/);
      const integ = (await admin.req('GET', '/integrations')).json().items.find((i: { key: string }) => i.key === 'redirected');
      expect(integ.pollStatus).toMatchObject({ status: 'failed', error: expect.stringMatching(/Blocked: 169\.254\.169\.254/) });
      // The preview says the same.
      const preview = (await admin.req('POST', '/integrations/redirected/poll-preview', {})).json();
      expect(preview.error).toMatch(/Blocked: 169\.254\.169\.254/);
    });

    it('answers 409 to a pushed message, even a correctly signed one, and stores nothing', async () => {
      const created = await admin.req('PUT', '/integrations/pulled', { adapter: 'generic', name: 'Pulled', mode: 'poll', config: mapping, poll: poll(`${REDIRECTOR}/items`) });
      expect(created.statusCode).toBe(201);
      const secret = (await admin.req('POST', '/integrations/pulled/rotate-secret')).json().inboundSecret as string;
      const body = JSON.stringify({ type: 'order.changed', data: { id: 'X-1' } });
      const id = `msg_${randomUUID()}`;
      const ts = Math.floor(Date.now() / 1000);
      const res = await env.app.inject({
        method: 'POST', url: '/integrations/pulled/inbound', payload: body,
        headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secret, id, ts, body) },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'integration_polls', title: expect.stringContaining('checks a URL') });
      expect((await admin.req('GET', '/integrations/pulled/messages')).json().items).toEqual([]);
      // Unsigned pushes still get the same 401 as any other integration: nothing is learned without the secret.
      const unsigned = await env.app.inject({ method: 'POST', url: '/integrations/pulled/inbound', payload: body, headers: { 'content-type': 'application/json' } });
      expect(unsigned.statusCode).toBe(401);
    });
  });

  it('refuses a mail server on a link-local IP literal', async () => {
    const res = await admin.req('PUT', '/email/settings', { host: '169.254.169.254', port: 25, tls: 'none', from: 'fieldline@example.com' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'blocked_host', title: expect.stringMatching(BLOCKED) });
  });
});
