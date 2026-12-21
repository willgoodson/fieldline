import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { sign } from '../scripts/lib/signing.js';

// Configurable inbound integrations: a system with no template, validation on save, the dry run, templates and
// replay. test/integrations.test.ts covers the bss, onecall and gis templates message by message.
describe('configurable inbound integrations', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller;
  const secrets: Record<string, string> = {};

  /** Posts a signed body the way an external system would. */
  const post = (key: string, body: unknown, id = `msg_${randomUUID()}`) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    return env.app.inject({
      method: 'POST', url: `/integrations/${key}/inbound`, payload: raw,
      headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secrets[key]!, id, ts, raw) },
    });
  };
  const jobCount = async () => (await env.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n as number;

  // A work-order system with its own envelope: { event, payload }.
  const crm = {
    envelope: { type: 'message.event', data: 'message.payload' },
    settings: { system: 'crm', jobType: 'drop_install' },
    messages: [
      {
        type: 'work.requested', description: 'A customer asked for an install.',
        fields: [{ path: 'id', type: 'string', required: true }, { path: 'site', type: 'object', required: true }],
        let: [{ name: 'title', value: '"Install for " + data.site.street' }],
        steps: [
          { op: 'upsertJob', as: 'upsert', externalId: 'data.id', jobType: 'settings.jobType',
            set: { title: 'title', address: '{line1: data.site.street, city: data.site.city}', location: 'data.site.point', priority: 'data.urgent == true ? "high" : nil' },
            customData: '{install_method: data.method}', snapshot: '{requestedBy: data.requestedBy}' },
          { op: 'addNote', when: 'data.requestedBy != nil', text: '"Requested by " + data.requestedBy', visibility: 'office' },
          { op: 'addHold', when: 'data.waitForCustomer == true', holdType: '"customer_unavailable"', reason: '"Waiting for the customer to confirm"' },
        ],
        result: { action: 'upsert.created ? "created" : "updated"', number: 'job.number' },
      },
      {
        type: 'work.confirmed', description: 'The customer confirmed.',
        fields: [{ path: 'id', type: 'string', required: true }],
        steps: [
          { op: 'findJob', by: 'externalRef', externalId: 'data.id', ifClosed: 'ignore' },
          { op: 'clearHold', as: 'cleared', holdTypes: '["customer_unavailable"]', note: '"Confirmed in the CRM"', onRefused: 'continue' },
        ],
        result: { action: '"confirmed"', holdCleared: 'cleared.ok' },
      },
      {
        type: 'work.cancelled',
        fields: [{ path: 'id', type: 'string', required: true }, { path: 'why', type: 'string', required: true }],
        steps: [
          { op: 'findJob', by: 'externalRef', externalId: 'data.id', ifClosed: 'ignore', closedReason: '"already " + job.stage.category' },
          { op: 'cancel', reasonField: '"cancel_reason"', reason: '"CRM: " + data.why' },
        ],
        result: { action: '"cancelled"', stage: 'job.stage.key' },
      },
    ],
  };
  const request = { event: 'work.requested', payload: { id: 'W-1', site: { street: '12 Birch Rd', city: 'Austin', point: point() }, method: 'aerial', requestedBy: 'Sam at the front desk', waitForCustomer: true } };

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
  });
  afterAll(async () => { await env.close(); });

  it('lists the templates and the operations a mapping can use', async () => {
    const presets = (await admin.req('GET', '/integrations/presets')).json().items;
    expect(presets.map((p: { key: string }) => p.key)).toEqual(['bss', 'onecall', 'gis']);
    const bss = presets[0];
    expect(bss.messages.map((m: { type: string }) => m.type)).toEqual(['service_order.created', 'service_order.updated', 'service_order.cancelled']);
    expect(bss.config).toMatchObject({ preset: 'bss', settings: { system: 'bss', jobTypes: { install: 'drop_install' } } });
    const ops = (await admin.req('GET', '/integrations/operations')).json();
    expect(ops.items.map((o: { op: string }) => o.op)).toEqual(expect.arrayContaining(['upsertJob', 'findJob', 'updateJob', 'transition', 'cancel', 'addHold', 'clearHold', 'addNote', 'linkRef', 'stop']));
    expect(ops.items.find((o: { op: string }) => o.op === 'findJob').fields.find((f: { name: string }) => f.name === 'by')).toMatchObject({ kind: 'choice', choices: ['externalRef', 'number'] });
    const adapters = (await admin.req('GET', '/integrations/adapters')).json().items;
    expect(adapters.map((a: { key: string }) => a.key)).toEqual(['generic', 'bss', 'onecall', 'gis']);
    expect((await dispatcher.req('GET', '/integrations/presets')).statusCode).toBe(403);
  });

  it('refuses a config with problems, saying where and why', async () => {
    const broken = structuredClone(crm);
    broken.messages[0]!.steps[0]!.externalId = 'dta.id';
    (broken.messages[1]!.steps as unknown[]).unshift({ op: 'addNote', text: '"x"' });
    const res = await admin.req('PUT', '/integrations/crm', { adapter: 'generic', name: 'CRM', config: broken });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('invalid_config');
    expect(res.json().details.problems).toEqual(expect.arrayContaining([
      { path: '/messages/0/steps/0/externalId', message: expect.stringContaining('unknown name dta (at 1:1)') },
      { path: '/messages/1/steps/0/op', message: expect.stringContaining('needs a job') },
    ]));
    expect((await admin.req('GET', '/integrations')).json().items).toEqual([]);
  });

  it('dry-runs a draft config before the integration exists, changing nothing', async () => {
    const before = await jobCount();
    const res = await admin.req('POST', '/integrations/crm/dry-run', { message: request, config: crm });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toMatchObject({ type: 'work.requested', matched: true, status: 'processed', jobId: null, values: { title: 'Install for 12 Birch Rd' } });
    expect(out.operations.map((o: { op: string; status: string }) => `${o.op}:${o.status}`)).toEqual(['upsertJob:run', 'addNote:run', 'addHold:run']);
    expect(out.operations[0]).toMatchObject({ label: 'Create or update job', summary: expect.stringMatching(/^Create a Residential Drop Install job "Install for 12 Birch Rd" linked to crm W-1$/),
      values: { externalId: 'W-1', jobType: 'drop_install', title: 'Install for 12 Birch Rd', address: { line1: '12 Birch Rd', city: 'Austin' } } });
    expect(out.operations[0].values.priority).toBeUndefined();
    expect(out.result).toEqual({ action: 'created' });
    expect(await jobCount()).toBe(before);
    // A config that does not compile is refused, as on save.
    expect((await admin.req('POST', '/integrations/crm/dry-run', { message: request, config: { messages: 'nope' } })).json().code).toBe('invalid_config');
    expect((await admin.req('POST', '/integrations/nope/dry-run', { message: request })).statusCode).toBe(404);
  });

  let jobId: string;

  it('receives messages from a system with no template', async () => {
    const put = await admin.req('PUT', '/integrations/crm', { adapter: 'generic', name: 'CRM', config: crm });
    expect(put.statusCode).toBe(201);
    expect(put.json().integration).toMatchObject({ adapter: 'generic', config: { settings: { system: 'crm' } } });
    secrets.crm = put.json().inboundSecret;

    const res = await post('crm', request, 'crm-1');
    expect(res.statusCode).toBe(200);
    const msg = res.json().message;
    expect(msg).toMatchObject({ status: 'processed', type: 'work.requested', result: { action: 'created' } });
    jobId = msg.jobId;
    const job = (await dispatcher.req('GET', `/jobs/${jobId}`)).json();
    expect(job).toMatchObject({ jobType: 'drop_install', title: 'Install for 12 Birch Rd', priority: 'normal', customData: { install_method: 'aerial' }, openHoldTypes: ['customer_unavailable'] });
    expect(job.externalRefs).toEqual([expect.objectContaining({ system: 'crm', externalId: 'W-1', snapshot: { requestedBy: 'Sam at the front desk' } })]);
    const notes = (await dispatcher.req('GET', `/jobs/${jobId}/comments`)).json().items;
    expect(notes.map((n: { body: string; visibility: string }) => [n.body, n.visibility])).toEqual([['Requested by Sam at the front desk', 'office']]);

    // The sender retries: answered from the first result. The same order sent again as a new message updates the job
    // without a second note or hold.
    expect((await post('crm', request, 'crm-1')).json()).toMatchObject({ duplicate: true });
    const again = (await post('crm', { ...request, payload: { ...request.payload, urgent: true } })).json().message;
    expect(again).toMatchObject({ status: 'processed', jobId, result: { action: 'updated' } });
    expect((await dispatcher.req('GET', `/jobs/${jobId}`)).json().priority).toBe('high');
    const holds = (await dispatcher.req('GET', `/jobs/${jobId}/holds`)).json().items;
    expect(holds.filter((h: { clearedAt: string | null }) => !h.clearedAt)).toHaveLength(1);
  });

  it('dry-runs against a real job: it is found, and nothing changes', async () => {
    const version = (await dispatcher.req('GET', `/jobs/${jobId}`)).json().version;
    const out = (await admin.req('POST', '/integrations/crm/dry-run', { message: { event: 'work.cancelled', payload: { id: 'W-1', why: 'moved away' } } })).json();
    expect(out).toMatchObject({ status: 'processed', jobId, result: { action: 'cancelled' } });
    expect(out.operations).toEqual([
      expect.objectContaining({ op: 'findJob', status: 'run', summary: expect.stringMatching(/^Found the job linked to crm W-1: /) }),
      expect.objectContaining({ op: 'cancel', status: 'run', summary: expect.stringMatching(/^Run 'cancel/i), values: expect.objectContaining({ transition: 'cancel', reason: 'CRM: moved away' }) }),
    ]);
    expect((await dispatcher.req('GET', `/jobs/${jobId}`)).json()).toMatchObject({ version, stage: { key: 'received' } });
    // An unknown type is reported as such.
    const unknown = (await admin.req('POST', '/integrations/crm/dry-run', { message: { event: 'work.moved', payload: {} } })).json();
    expect(unknown).toMatchObject({ matched: false, status: 'ignored', result: { reason: "unhandled message type 'work.moved'" }, operations: [] });
  });

  it('clears the hold and cancels through the workflow', async () => {
    const confirmed = (await post('crm', { event: 'work.confirmed', payload: { id: 'W-1' } })).json().message;
    expect(confirmed).toMatchObject({ status: 'processed', jobId, result: { action: 'confirmed', holdCleared: true } });
    // Nothing left to clear: the step carries on, as configured.
    const twice = (await post('crm', { event: 'work.confirmed', payload: { id: 'W-1' } })).json().message;
    expect(twice.result).toEqual({ action: 'confirmed', holdCleared: false });

    const cancelled = (await post('crm', { event: 'work.cancelled', payload: { id: 'W-1', why: 'moved away' } })).json().message;
    expect(cancelled).toMatchObject({ status: 'processed', jobId, result: { action: 'cancelled', stage: 'cancelled' } });
    const job = (await dispatcher.req('GET', `/jobs/${jobId}`)).json();
    expect(job.customData.cancel_reason).toBe('CRM: moved away');
    const late = (await post('crm', { event: 'work.cancelled', payload: { id: 'W-1', why: 'again' } })).json().message;
    expect(late).toMatchObject({ status: 'ignored', jobId, result: { reason: 'already cancelled' } });
  });

  it('keeps a message that fails on the mapping, and replays it after the config is fixed', async () => {
    const res = await post('crm', { event: 'work.requested', payload: { id: 'W-2', site: { city: 'Austin' } } });
    expect(res.statusCode).toBe(422);
    const failed = (await admin.req('GET', '/integrations/crm/messages?status=failed')).json().items;
    expect(failed).toHaveLength(1);
    expect(failed[0].error).toMatchObject({ code: 'mapping_failed', message: expect.stringContaining("value 'title'") });

    // The admin makes the title cope with a missing street, checks with a dry run, saves and replays.
    const fixed = structuredClone(crm);
    fixed.messages[0]!.let = [{ name: 'title', value: '"Install for " + (data.site.street ?? data.id)' }];
    const dry = (await admin.req('POST', '/integrations/crm/dry-run', { message: failed[0].payload, config: fixed })).json();
    expect(dry).toMatchObject({ status: 'processed', values: { title: 'Install for W-2' } });
    expect((await admin.req('PUT', '/integrations/crm', { adapter: 'generic', name: 'CRM', config: fixed })).statusCode).toBe(200);
    const replayed = (await admin.req('POST', `/integrations/crm/messages/${failed[0].id}/replay`)).json();
    expect(replayed).toMatchObject({ status: 'processed', attempts: 2, error: null, result: { action: 'created' } });
    expect((await dispatcher.req('GET', `/jobs/${replayed.jobId}`)).json().title).toBe('Install for W-2');
  });

  it('starts from a template: the BSS template behaves as the BSS adapter did', async () => {
    const bss = (await admin.req('GET', '/integrations/presets')).json().items.find((p: { key: string }) => p.key === 'bss');
    const put = await admin.req('PUT', '/integrations/orders', { adapter: 'generic', name: 'Orders', config: bss.config });
    expect(put.statusCode).toBe(201);
    secrets.orders = put.json().inboundSecret;
    const order = { orderId: 'SO-9', orderType: 'install', accountId: 'A-1', serviceTier: '1g', address: { line1: '5 Pine St' } };
    const msg = (await post('orders', { type: 'service_order.created', data: order })).json().message;
    expect(msg).toMatchObject({ status: 'processed', result: { action: 'created', number: expect.any(String) } });
    const job = (await dispatcher.req('GET', `/jobs/${msg.jobId}`)).json();
    expect(job).toMatchObject({ title: 'Drop install – 5 Pine St', customData: { service_tier: '1g' } });
    expect(job.externalRefs[0]).toMatchObject({ system: 'bss', externalId: 'SO-9', snapshot: { accountId: 'A-1', orderType: 'install', status: 'open' } });
  });

  it('moves integrations stored with the old built-in adapters onto their templates', async () => {
    // As an install from before the upgrade had them: adapter 'bss' with a partial config.
    const client = (await admin.req('POST', '/clients', { name: 'integration:legacy', role: 'service', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] })).json();
    const clientId = client.client?.id ?? client.id;
    await env.db.query(`INSERT INTO integrations (key, adapter, name, client_id, inbound_secret, config) VALUES ('legacy', 'bss', 'Legacy BSS', $1, 'whsec_bGVnYWN5bGVnYWN5bGVnYWN5', $2)`,
      [clientId, JSON.stringify({ system: 'legacy_bss', jobTypes: { repair: 'drop_install' } })]);
    secrets.legacy = 'whsec_bGVnYWN5bGVnYWN5bGVnYWN5';
    await env.db.query(readFileSync(new URL('../migrations/011_configurable_integrations.sql', import.meta.url), 'utf8'));
    const stored = (await admin.req('GET', '/integrations')).json().items.find((i: { key: string }) => i.key === 'legacy');
    expect(stored).toMatchObject({ adapter: 'generic', config: { preset: 'bss', settings: { system: 'legacy_bss', jobTypes: { repair: 'drop_install' }, cancelTransition: 'cancel' } } });
    const msg = (await post('legacy', { type: 'service_order.created', data: { orderId: 'R-1', orderType: 'repair', address: { line1: '9 Ash Ct' } } })).json().message;
    expect(msg).toMatchObject({ status: 'processed', result: { action: 'created' } });
    const job = (await dispatcher.req('GET', `/jobs/${msg.jobId}`)).json();
    expect(job).toMatchObject({ title: 'repair – 9 Ash Ct', externalRefs: [expect.objectContaining({ system: 'legacy_bss', externalId: 'R-1' })] });
    // Old senders of a config update keep working: settings laid over the template.
    const upd = await admin.req('PUT', '/integrations/legacy', { adapter: 'bss', name: 'Legacy BSS', config: { system: 'legacy_bss' } });
    expect(upd.json().integration.config.settings).toMatchObject({ system: 'legacy_bss', jobTypes: { install: 'drop_install' } });
  });
});
