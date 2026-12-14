import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';
import { verify } from '../src/webhooks/signing.js';
import { defaultWorkerOptions, type WorkerOptions } from '../src/webhooks/workers.js';
import { deliverOnce, relayOnce } from './workers.js';

// Receiver port must stay inside the project's 57000-57500 range.
const RECEIVER_PORT = 57103;

describe('workflow actions: send and notify', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, tech: Caller, otherTech: Caller, noc: Caller, contractor: Caller;
  let server: Server;
  const received: { path: string; headers: Record<string, string | undefined>; body: Record<string, unknown> }[] = [];
  const secrets: Record<string, string> = {};
  const fast: WorkerOptions = { ...defaultWorkerOptions, backoffSeconds: () => 0, requestTimeoutMs: 2000 };
  const pump = async () => {
    while ((await relayOnce(env, 100)) > 0);
    while ((await deliverOnce(env, fast)) > 0);
  };
  const inbox = async (c: Caller) => (await c.req('GET', '/me/notifications')).json();
  const raw: Record<string, string> = {};

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    const scopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    dispatcher = await caller(env, 'dispatcher', { scopes, name: 'dispatch' });
    tech = await caller(env, 'technician', { scopes, departments: ['field_ops'], name: 'tech-on-crew' });
    otherTech = await caller(env, 'technician', { scopes, departments: ['field_ops'], name: 'tech-elsewhere' });
    noc = await caller(env, 'department_lead', { scopes, departments: ['noc'], name: 'noc-lead' });
    contractor = await caller(env, 'contractor', { scopes, orgId: await orgId(env.db, 'acme'), name: 'acme-tech' });
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        raw[req.url!] = body;
        received.push({ path: req.url!, headers: req.headers as Record<string, string>, body: JSON.parse(body) });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(RECEIVER_PORT, '127.0.0.1', r));
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await env.close();
  });

  it('sets up targets once, returning the secret only on creation', async () => {
    for (const [key, transform] of [['onecall', 'onecall.v1'], ['billing', 'billing.v1'], ['oncall', 'alert.v1']] as const) {
      const res = await admin.req('PUT', `/action-targets/${key}`, { name: key, url: `http://127.0.0.1:${RECEIVER_PORT}/${key}`, transform, transformConfig: { baseUrl: 'https://jms.example' } });
      expect(res.statusCode).toBe(201);
      secrets[key] = res.json().secret;
    }
    const again = await admin.req('PUT', '/action-targets/billing', { name: 'Billing', url: `http://127.0.0.1:${RECEIVER_PORT}/billing` });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ secret: null, target: { key: 'billing', name: 'Billing', transform: 'billing.v1' } });
    expect((await admin.req('GET', '/action-targets')).json().items.map((t: { key: string }) => t.key)).toEqual(['billing', 'oncall', 'onecall']);
    // Target URLs and transform settings are internal setup: not for dispatchers, techs or contractors.
    expect((await dispatcher.req('GET', '/action-targets')).statusCode).toBe(403);
    expect((await dispatcher.req('PUT', '/action-targets/x', { name: 'x', url: 'http://x' })).statusCode).toBe(403);
  });

  it('alerts the booked crew, sends the locate to 811, and nothing reaches people off the job', async () => {
    const utility = await orgId(env.db, 'utility', 'internal');
    const crew = await makeCrew(env, admin, 'drop-crew', utility, [tech.clientId]);
    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point(),
      address: { line1: '9 Elm St' }, customData: { scheduled_date: '2027-01-05', appointment_window: 'am' } })).json();
    await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crew, ...slot(48) });
    expect((await dispatcher.req('POST', `/jobs/${job.id}/transitions`, { transition: 'schedule' })).statusCode).toBe(200);

    const mine = await inbox(tech);
    expect(mine.unread).toBe(1);
    expect(mine.items[0]).toMatchObject({ jobId: job.id, jobNumber: job.number, message: `You are booked on ${job.number}: Drop (9 Elm St)`, urgent: false, readAt: null });
    expect((await inbox(otherTech)).unread).toBe(0);
    expect((await inbox(contractor)).unread).toBe(0);

    await dispatcher.req('POST', `/jobs/${job.id}/transitions`, { transition: 'request_locate' });
    await pump();
    const locates = received.filter((r) => r.path === '/onecall');
    expect(locates).toHaveLength(1);
    expect(verify(secrets.onecall!, locates[0]!.headers, raw['/onecall']!)).toBe(true);
    expect(locates[0]!.body).toMatchObject({ type: 'locate.requested', callbackRef: job.number, notes: 'Waiting for 811 locate marks' });
    expect(locates[0]!.body.holdId).toMatch(/^hld_/);
    // Billing and the pager were not addressed.
    expect(received.filter((r) => r.path !== '/onecall')).toHaveLength(0);

    const marked = (await tech.req('POST', '/me/notifications/read', { all: true })).json();
    expect(marked.marked).toBe(1);
    expect((await inbox(tech)).unread).toBe(0);
  });

  it('pages on-call and alerts dispatch and the NOC when a fiber cut comes in', async () => {
    const cut = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_cut', title: 'Cut on FM 2222', location: point(), address: { line1: 'FM 2222' } })).json();
    expect((await inbox(dispatcher)).items[0]).toMatchObject({ message: 'Fiber cut reported: Cut on FM 2222', urgent: true });
    expect((await inbox(noc)).unread).toBe(1);
    expect((await inbox(tech)).unread).toBe(0);
    await pump();
    const pages = received.filter((r) => r.path === '/oncall');
    expect(pages).toHaveLength(1);
    expect(pages[0]!.body).toMatchObject({
      type: 'alert', message: 'Fiber cut reported: Cut on FM 2222', urgent: true,
      job: { number: cut.number }, link: `https://jms.example/portal/#job=${cut.id}`,
    });
    const history = (await admin.req('GET', `/events?jobId=${cut.id}&types=job.notified`)).json().events;
    expect(history[0].data).toMatchObject({ recipients: 2, target: 'oncall' });
  });

  it('checks notify audiences when a workflow is validated', async () => {
    const def = (await admin.req('GET', '/workflows/fiber_cut/versions/1')).json().definition;
    def.onCreate.push({ type: 'notify', to: {}, message: 'nobody' }, { type: 'notify', to: { departments: ['nope'] }, message: 'x' });
    const res = (await admin.req('POST', '/workflows/validate', { definition: def })).json();
    expect(res.problems.map((p: { message: string }) => p.message)).toEqual([
      'notify needs at least one audience: assignedCrew, departments or roles',
      "unknown department 'nope'",
    ]);
  });
});
