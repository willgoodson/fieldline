import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, orgId, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { verify } from '../scripts/lib/signing.js';
import { defaultWorkerOptions, deliverOnce, relayOnce, type WorkerOptions } from './workers.js';

// Receiver port must stay inside the project's 57000-57500 range.
const RECEIVER_PORT = 57104;

describe('chat and automation presets (template.v1), preview and test send', () => {
  let env: TestEnv;
  let admin: Caller, configOnly: Caller, contractor: Caller, tech: Caller;
  let server: Server;
  let jobId = '';
  const received: { path: string; headers: Record<string, string | undefined>; body: string }[] = [];
  const base = `http://127.0.0.1:${RECEIVER_PORT}`;
  const fast: WorkerOptions = { ...defaultWorkerOptions, backoffSeconds: () => 0, requestTimeoutMs: 2000 };
  const pump = async () => {
    while ((await relayOnce(env, 100)) > 0);
    while ((await deliverOnce(env, fast)) > 0);
  };
  const preset = async (key: string) => (await admin.req('GET', '/webhooks/presets')).json().items.find((p: { key: string }) => p.key === key);

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    configOnly = await caller(env, 'admin', { scopes: ['admin:config', 'jobs:read'], name: 'config-only' });
    contractor = await caller(env, 'contractor', { scopes: ['jobs:read', 'webhooks:manage'], orgId: await orgId(env.db, 'acme') });
    tech = await caller(env, 'technician', { scopes: ['jobs:read'] });
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, headers: req.headers as Record<string, string>, body });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(RECEIVER_PORT, '127.0.0.1', r));
    jobId = (await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop at Elm', location: point(), address: { line1: '12 Elm St', city: 'Austin' } })).json().id;
    await pump(); // seed and setup events predate the subscriptions below
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await env.close();
  });

  it('lists chat and automation presets as data, for webhook and target admins only', async () => {
    const res = await admin.req('GET', '/webhooks/presets');
    expect(res.statusCode).toBe(200);
    const keys = res.json().items.map((p: { key: string }) => p.key);
    expect(keys).toEqual(expect.arrayContaining(['slack', 'teams', 'google-chat', 'discord', 'mattermost', 'pagerduty', 'opsgenie', 'twilio-sms', 'ntfy', 'email', 'automation', 'json', 'rest']));
    // Zapier, Make and n8n took the same flat JSON: one automation preset now.
    expect(keys).not.toEqual(expect.arrayContaining(['zapier']));
    for (const p of res.json().items) {
      expect(p).toMatchObject({ transform: 'template.v1', urlHint: expect.any(String), url: expect.any(String), transformConfig: expect.any(Object) });
      expect(['chat', 'alerting', 'messaging', 'email', 'automation', 'developer']).toContain(p.category);
    }
    const byKey = Object.fromEntries(res.json().items.map((p: { key: string }) => [p.key, p]));
    expect(byKey.opsgenie.credentials).toMatchObject({ type: 'header', name: 'Authorization', prefix: 'GenieKey', required: true });
    expect(byKey['twilio-sms']).toMatchObject({ credentials: { type: 'basic', required: true }, transformConfig: { format: 'form' } });
    expect(byKey.pagerduty).toMatchObject({ url: 'https://events.pagerduty.com/v2/enqueue', credentials: { type: 'secret' } });
    expect(byKey.slack.credentials).toBeNull();
    expect((await configOnly.req('GET', '/webhooks/presets')).statusCode).toBe(200);
    expect((await contractor.req('GET', '/webhooks/presets')).statusCode).toBe(403);
    expect((await tech.req('GET', '/webhooks/presets')).statusCode).toBe(403);
    // The template transform is listed with the built-in ones.
    expect((await admin.req('GET', '/webhooks/transforms')).json().items.map((t: { key: string }) => t.key)).toContain('template.v1');
  });

  it('previews the rendered payload for the newest matching event without sending anything', async () => {
    const slack = await preset('slack');
    const before = received.length;
    const res = await admin.req('POST', '/webhooks/preview', {
      url: `${base}/slack`, eventTypes: ['job.created'], transform: 'template.v1', transformConfig: { ...slack.transformConfig, baseUrl: 'https://fl.example' },
    });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toMatchObject({ eventType: 'job.created', sample: false, skipped: false, contentType: 'application/json', error: null });
    const body = JSON.parse(out.payload);
    expect(body.text).toMatch(/^[A-Z]+-[\d-]+ Drop at Elm: New job$/);
    expect(body.blocks[0].text.text).toContain('12 Elm St, Austin');
    expect(body.blocks[0].text.text).toContain(`<https://fl.example/workorders/#job=${jobId}|Open job>`);
    expect(received.length).toBe(before);

    // No event of the type yet: a made-up sample on the newest job.
    const sample = (await admin.req('POST', '/webhooks/preview', { eventTypes: ['job.sla_breached'], transform: 'template.v1', transformConfig: { body: { n: '{{ job.number }}', t: '{{ event.type }}' } } })).json();
    expect(sample).toMatchObject({ sample: true, eventType: 'job.sla_breached' });
    expect(JSON.parse(sample.payload)).toEqual({ n: expect.stringMatching(/^[A-Z]+-/), t: 'job.sla_breached' });

    // As a target: a workflow notification.
    const target = (await configOnly.req('POST', '/webhooks/preview', { targetKey: 'oncall', transform: 'template.v1', transformConfig: (await preset('discord')).transformConfig })).json();
    expect(target.eventType).toBe('job.notified');
    expect(JSON.parse(target.payload).content).toContain('Sample message from a workflow step');

    // No transform: the CloudEvent.
    const ce = (await admin.req('POST', '/webhooks/preview', { eventTypes: ['job.*'] })).json();
    expect(ce.contentType).toBe('application/cloudevents+json');
    expect(JSON.parse(ce.payload)).toMatchObject({ specversion: '1.0' });
  });

  it('refuses a broken template when saving and when previewing', async () => {
    const bad = { name: 'bad', url: `${base}/bad`, eventTypes: ['job.*'], transform: 'template.v1', transformConfig: { body: { text: '{{ job.number | shout }}' } } };
    const res = await admin.req('POST', '/webhooks', bad);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'invalid_template', title: expect.stringContaining('unknown filter') });
    expect((await admin.req('POST', '/webhooks/preview', bad)).json().code).toBe('invalid_template');
    const sig = await admin.req('PUT', '/action-targets/x', { name: 'x', url: `${base}/x`, transform: 'template.v1', transformConfig: { headers: { 'webhook-signature': 'v1,forged' } } });
    expect(sig.statusCode).toBe(400);
    const ok = (await admin.req('POST', '/webhooks', { ...bad, transformConfig: { body: { a: 1 } } })).json();
    const patch = await admin.req('PATCH', `/webhooks/${ok.id}`, { transformConfig: { body: '{{ unclosed' } });
    expect(patch.statusCode).toBe(400);
    await admin.req('DELETE', `/webhooks/${ok.id}`);
  });

  it('delivers rendered, signed payloads with template headers, and test sends the rendered message', async () => {
    const zapier = await preset('automation');
    const sub = (await admin.req('POST', '/webhooks', {
      name: 'Zap', url: `${base}/zap`, eventTypes: ['job.updated'], transform: 'template.v1',
      transformConfig: { ...zapier.transformConfig, headers: { 'X-Team': 'ops-{{ job.priority }}' } },
    })).json();
    const job = (await admin.req('GET', `/jobs/${jobId}`)).json();
    const etag = (await admin.req('GET', `/jobs/${jobId}`)).headers.etag as string;
    expect((await admin.req('PATCH', `/jobs/${jobId}`, { title: 'Drop at Elm St' }, { 'if-match': etag })).statusCode).toBe(200);
    await pump();
    const got = received.filter((r) => r.path === '/zap');
    expect(got).toHaveLength(1);
    expect(verify(sub.secret, got[0]!.headers, got[0]!.body)).toBe(true);
    expect(got[0]!.headers['content-type']).toBe('application/json');
    expect(got[0]!.headers['x-team']).toBe(`ops-${job.priority}`);
    expect(JSON.parse(got[0]!.body)).toMatchObject({ event_type: 'job.updated', job_id: jobId, job_title: 'Drop at Elm St', address: '12 Elm St, Austin' });

    const t = (await admin.req('POST', `/webhooks/${sub.id}/test`)).json();
    expect(t).toMatchObject({ ok: true, status: 200 });
    const last = received.at(-1)!;
    expect(last.path).toBe('/zap');
    expect(last.body).toBe(t.payload);
    expect(JSON.parse(t.payload)).toMatchObject({ event_type: 'webhook.test', summary: expect.stringContaining('No action is needed') });
  });
});
