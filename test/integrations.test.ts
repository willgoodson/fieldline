import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, eventTypes, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';
import { sign, verify } from '../src/webhooks/signing.js';
import { defaultWorkerOptions, type WorkerOptions } from '../src/webhooks/workers.js';
import { deliverOnce, relayOnce } from './workers.js';

// Receiver port must stay inside the project's 57000-57500 range.
const RECEIVER_PORT = 57102;

describe('Phase 4: integrations', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller;
  let server: Server;
  const received: { path: string; headers: Record<string, string | undefined>; body: string }[] = [];
  const secrets: Record<string, string> = {};
  const fast: WorkerOptions = { ...defaultWorkerOptions, backoffSeconds: () => 0, requestTimeoutMs: 2000 };
  const pump = async () => {
    while ((await relayOnce(env, 100)) > 0);
    while ((await deliverOnce(env, fast)) > 0);
  };

  /** Sends a signed message the way an external system would. */
  const send = (key: string, type: string, data: unknown, opts: { id?: string; secret?: string } = {}) => {
    const body = JSON.stringify({ type, timestamp: new Date().toISOString(), data });
    const id = opts.id ?? `msg_${randomUUID()}`;
    const ts = Math.floor(Date.now() / 1000);
    return env.app.inject({
      method: 'POST', url: `/integrations/${key}/inbound`, payload: body,
      headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sign(opts.secret ?? secrets[key]!, id, ts, body) },
    });
  };

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'webhooks:manage'] });
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, headers: req.headers as Record<string, string>, body });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(RECEIVER_PORT, '127.0.0.1', r));
    for (const key of ['bss', 'onecall', 'gis']) {
      const adapter = key;
      const res = await admin.req('PUT', `/integrations/${key}`, { adapter, name: `${adapter} test` });
      expect(res.statusCode).toBe(201);
      secrets[key] = res.json().inboundSecret;
    }
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await env.close();
  });

  const order = { orderId: 'SO-88231', orderType: 'install', accountId: 'ACC-1001', serviceTier: '1g', installMethod: 'underground',
    address: { line1: '1401 Oak St', city: 'Austin', state: 'TX', zip: '78701' }, location: point(), customer: { name: 'Pat Doe', phone: '512-555-0101' } };

  describe('inbound: BSS service orders', () => {
    let jobId: string;

    it('refuses unsigned, badly signed and unknown-integration messages alike', async () => {
      expect((await send('bss', 'service_order.created', order, { secret: secrets.gis })).statusCode).toBe(401);
      expect((await send('nope', 'service_order.created', order, { secret: secrets.bss })).statusCode).toBe(401);
      const unsigned = await env.app.inject({ method: 'POST', url: '/integrations/bss/inbound', payload: { type: 'x', data: {} } });
      expect(unsigned.statusCode).toBe(401);
    });

    it('creates the job from a new order, keeping customer details in the BSS', async () => {
      const res = await send('bss', 'service_order.created', order, { id: 'bss-evt-1' });
      expect(res.statusCode).toBe(200);
      const { message, duplicate } = res.json();
      expect(duplicate).toBe(false);
      expect(message).toMatchObject({ status: 'processed', type: 'service_order.created', result: { action: 'created' } });
      jobId = message.jobId;
      const job = (await dispatcher.req('GET', `/jobs/${jobId}`)).json();
      expect(job).toMatchObject({ jobType: 'drop_install', title: 'Drop install – 1401 Oak St', customData: { service_tier: '1g', install_method: 'underground' } });
      expect(job.externalRefs).toEqual([expect.objectContaining({ system: 'bss', externalId: 'SO-88231' })]);
      expect(JSON.stringify(job)).not.toContain('Pat Doe');
      const created = (await admin.req('GET', `/events?jobId=${jobId}&types=job.created`)).json().events[0];
      expect(created.data.actor.name).toBe('integration:bss');
    });

    it('answers a retried message from its first result', async () => {
      const again = await send('bss', 'service_order.created', order, { id: 'bss-evt-1' });
      expect(again.json()).toMatchObject({ duplicate: true, message: { jobId, attempts: 1 } });
      const { rows } = await env.db.query(`SELECT count(*)::int AS n FROM jobs WHERE job_type = 'drop_install'`);
      expect(rows[0].n).toBe(1);
    });

    it('applies order changes and ignores orders that are not field work', async () => {
      const upd = (await send('bss', 'service_order.updated', { ...order, serviceTier: '2g' })).json().message;
      expect(upd).toMatchObject({ status: 'processed', jobId, result: { action: 'updated' } });
      expect((await dispatcher.req('GET', `/jobs/${jobId}`)).json().customData.service_tier).toBe('2g');
      const other = (await send('bss', 'service_order.created', { ...order, orderId: 'SO-2', orderType: 'plan_change' })).json().message;
      expect(other).toMatchObject({ status: 'ignored', result: { reason: "order type 'plan_change' is not field work" } });
    });

    it('keeps a bad message as failed (422) and runs it again on replay', async () => {
      const bad = await send('bss', 'service_order.created', { ...order, orderId: 'SO-3', serviceTier: 7 });
      expect(bad.statusCode).toBe(422);
      const messageId = bad.json().details.messageId;
      const failed = (await admin.req('GET', '/integrations/bss/messages?status=failed')).json().items;
      expect(failed.map((m: { id: string }) => m.id)).toEqual([messageId]);
      expect(failed[0].error.code).toBe('invalid_custom_data');

      // An admin widens the field map so the tier is left out, then replays.
      await admin.req('PUT', '/integrations/bss', { adapter: 'bss', name: 'bss test', config: { customFields: { installMethod: 'install_method' } } });
      const replayed = (await admin.req('POST', `/integrations/bss/messages/${messageId}/replay`)).json();
      expect(replayed).toMatchObject({ status: 'processed', attempts: 2, error: null, result: { action: 'created' } });
      await admin.req('PUT', '/integrations/bss', { adapter: 'bss', name: 'bss test', config: {} });
    });

    it('cancels the job when the order is cancelled, once', async () => {
      const res = (await send('bss', 'service_order.cancelled', { orderId: 'SO-3', reason: 'customer moved' })).json().message;
      expect(res).toMatchObject({ status: 'processed', result: { action: 'cancelled' } });
      const job = (await dispatcher.req('GET', `/jobs/${res.jobId}`)).json();
      expect(job.stage.key).toBe('cancelled');
      expect(job.customData.cancel_reason).toBe('Cancelled in BSS: customer moved');
      const again = (await send('bss', 'service_order.cancelled', { orderId: 'SO-3' })).json().message;
      expect(again).toMatchObject({ status: 'ignored', result: { reason: 'job is already cancelled' } });
    });

    it('lists integrations with their traffic, without secrets', async () => {
      const list = (await admin.req('GET', '/integrations')).json().items;
      const b = list.find((i: { key: string }) => i.key === 'bss');
      expect(b.last24h.processed).toBeGreaterThanOrEqual(4);
      expect(b.last24h.ignored).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(list)).not.toContain('whsec_');
      expect((await dispatcher.req('GET', '/integrations')).statusCode).toBe(403);
    });
  });

  describe('811 round trip', () => {
    let jobId: string;
    let number: string;

    it('sends a locate request when the job goes on a locate hold', async () => {
      const sub = await admin.req('POST', '/webhooks', {
        name: '811 center', url: `http://127.0.0.1:${RECEIVER_PORT}/onecall`, eventTypes: ['hold.added'],
        transform: 'onecall.v1', transformConfig: { excavator: { company: 'Utility Field Ops', phone: '512-555-0100' } },
      });
      expect(sub.statusCode).toBe(201);
      expect(sub.json()).toMatchObject({ transform: 'onecall.v1' });
      const bad = await admin.req('POST', '/webhooks', { name: 'x', url: 'http://127.0.0.1:1/x', eventTypes: ['*'], transform: 'nope' });
      expect(bad.json().code).toBe('unknown_transform');

      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point(),
        address: { line1: '9 Elm St' }, customData: { scheduled_date: '2027-01-05', appointment_window: 'am' } })).json();
      jobId = job.id;
      number = job.number;
      const crew = await makeCrew(env, admin, 'crew-811', await orgId(env.db, 'utility', 'internal'));
      await dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId: crew, ...slot(48) });
      // A hold that is not a locate is skipped, not sent.
      await dispatcher.req('POST', `/jobs/${jobId}/holds`, { type: 'customer_unavailable' });
      await dispatcher.req('POST', `/jobs/${jobId}/holds/clear`, { types: ['customer_unavailable'] });
      expect((await dispatcher.req('POST', `/jobs/${jobId}/transitions`, { transition: 'schedule' })).statusCode).toBe(200);
      expect((await dispatcher.req('POST', `/jobs/${jobId}/transitions`, { transition: 'request_locate' })).statusCode).toBe(200);
      await pump();

      const sent = received.filter((r) => r.path === '/onecall');
      expect(sent).toHaveLength(1);
      expect(sent[0]!.headers['content-type']).toBe('application/json');
      expect(verify(sub.json().secret, sent[0]!.headers, sent[0]!.body)).toBe(true);
      expect(JSON.parse(sent[0]!.body)).toMatchObject({
        type: 'locate.requested', callbackRef: number, workType: 'drop_install', excavationDate: '2027-01-05',
        address: { line1: '9 Elm St' }, excavator: { company: 'Utility Field Ops' }, notes: 'Waiting for 811 locate marks',
      });
      const deliveries = (await admin.req('GET', `/webhooks/${sub.json().id}/deliveries`)).json().items;
      expect(deliveries.map((d: { status: string }) => d.status).sort()).toEqual(['delivered', 'skipped']);
    });

    it('links the ticket the center opens and completes the request task', async () => {
      const res = (await send('onecall', 'ticket.created', { ticketNumber: '2412-0042', callbackRef: number, dueAt: '2027-01-03T17:00:00Z' })).json().message;
      expect(res).toMatchObject({ status: 'processed', jobId, result: { action: 'ticket_linked', done: ['recorded locate_ticket_number', 'completed request task'] } });
      const job = (await dispatcher.req('GET', `/jobs/${jobId}?include=tasks`)).json();
      expect(job.customData.locate_ticket_number).toBe('2412-0042');
      expect(job.externalRefs.map((r: { system: string }) => r.system)).toContain('onecall');
      expect(job.tasks.find((t: { title: string }) => t.title === 'Submit 811 locate request').status).toBe('done');
    });

    it('waits for every utility, raises conflicts as tasks, and releases the job when all have marked', async () => {
      const partial = (await send('onecall', 'ticket.responded', { ticketNumber: '2412-0042', responses: [{ utility: 'Gas', status: 'marked' }, { utility: 'Power', status: 'pending' }] })).json().message;
      expect(partial.result).toEqual({ action: 'waiting', waitingOn: ['Power'] });

      const conflictRes = (await send('onecall', 'ticket.responded', { ticketNumber: '2412-0042', responses: [{ utility: 'Gas', status: 'marked' }, { utility: 'Power', status: 'conflict' }] })).json().message;
      expect(conflictRes.result).toEqual({ action: 'conflict', conflicts: ['Power'] });
      let job = (await dispatcher.req('GET', `/jobs/${jobId}?include=tasks`)).json();
      const task = job.tasks.find((t: { title: string }) => t.title.startsWith('Resolve 811 conflict'));
      expect(task).toMatchObject({ department: 'locates', status: 'open' });
      expect(job.onHold).toBe(true);

      await dispatcher.req('PATCH', `/tasks/${task.id}`, { status: 'done' }, { 'if-match': `"${task.version}"` });
      const done = (await send('onecall', 'ticket.responded', { ticketNumber: '2412-0042', responses: [{ utility: 'Gas', status: 'marked' }, { utility: 'Power', status: 'clear' }] })).json().message;
      expect(done.result).toMatchObject({ action: 'locates_complete', holdCleared: true, transition: { key: 'locates_complete', to: 'ready' } });
      job = (await dispatcher.req('GET', `/jobs/${jobId}`)).json();
      expect(job).toMatchObject({ onHold: false, stage: { key: 'ready' } });
      const ref = job.externalRefs.find((r: { system: string }) => r.system === 'onecall');
      expect(ref.snapshot).toMatchObject({ status: 'complete' });
      const holds = (await dispatcher.req('GET', `/jobs/${jobId}/holds`)).json().items;
      expect(holds.find((h: { type: string }) => h.type === 'locate_pending').clearNote).toBe('811 ticket 2412-0042: Gas marked, Power clear');
    });
  });

  describe('GIS features', () => {
    it('refreshes linked snapshots and holds open work when a feature is retired', async () => {
      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop off FDH-12', location: point(),
        externalRefs: [{ system: 'gis', externalId: 'fdh/FDH-12', snapshot: { attributes: { ports: 288 } } }] })).json();
      const unknown = (await send('gis', 'feature.updated', { layer: 'fdh', featureId: 'FDH-99', attributes: {} })).json().message;
      expect(unknown.status).toBe('ignored');

      const upd = (await send('gis', 'feature.updated', { layer: 'fdh', featureId: 'FDH-12', attributes: { ports: 432 } })).json().message;
      expect(upd).toMatchObject({ status: 'processed', jobId: job.id });
      let view = (await dispatcher.req('GET', `/jobs/${job.id}`)).json();
      expect(view.externalRefs[0].snapshot.attributes).toEqual({ ports: 432 });
      expect(await eventTypes(env.db, job.id)).toContain('job.external_ref_updated');

      await send('gis', 'feature.retired', { layer: 'fdh', featureId: 'FDH-12', reason: 'replaced by FDH-14' });
      view = (await dispatcher.req('GET', `/jobs/${job.id}`)).json();
      expect(view.openHoldTypes).toEqual(['design_change']);
      const again = (await send('gis', 'feature.retired', { layer: 'fdh', featureId: 'FDH-12' })).json().message;
      expect(again.result).toEqual({ action: 'already_on_hold' });
    });
  });

  describe('outbound: billing', () => {
    it('sends completed work with approved time & materials, and skips other jobs', async () => {
      await admin.req('POST', '/webhooks', {
        name: 'billing', url: `http://127.0.0.1:${RECEIVER_PORT}/billing`, eventTypes: ['job.completed'],
        transform: 'billing.v1', transformConfig: { jobTypes: ['underground_bore'] },
      });
      const bore = (await dispatcher.req('POST', '/jobs', { jobType: 'underground_bore', title: 'Bore', location: point() })).json();
      await env.db.query(`INSERT INTO usage_entries (id, job_id, org_id, code, kind, unit, quantity, work_date, status, stage, submitted_by)
        SELECT 'use_t1', $1, (SELECT id FROM orgs WHERE key = 'utility'), code, kind, unit, 220, current_date, 'approved', 'in_progress', 'x' FROM usage_codes WHERE code = 'UNIT-BORE-FT'`, [bore.id]);
      await env.db.query(`UPDATE jobs SET stage = 'complete', stage_category = 'done', closed_at = now() WHERE id = $1`, [bore.id]);
      const { emitEvent } = await import('../src/events/emit.js');
      const { withTx } = await import('../src/db/pool.js');
      for (const id of [bore.id, (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point() })).json().id]) {
        await withTx(env.db, (tx) => emitEvent(tx, { type: 'job.completed', jobId: id, actor: { clientId: 'x', name: 'x', role: 'admin' }, data: {} }));
      }
      await pump();
      const bills = received.filter((r) => r.path === '/billing').map((r) => JSON.parse(r.body));
      expect(bills).toHaveLength(1);
      expect(bills[0]).toMatchObject({
        type: 'work_order.completed', workOrder: bore.number, jobType: 'underground_bore', unreviewedEntries: 0,
        lines: [{ code: 'UNIT-BORE-FT', unit: 'ft', quantity: 220, company: 'utility', entries: 1 }],
      });
    });
  });
});
