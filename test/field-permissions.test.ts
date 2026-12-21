import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

describe('what people in the field may change', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, techA: Caller, techB: Caller, lead: Caller;
  let crewA: string;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
    const fieldScopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    techA = await caller(env, 'technician', { scopes: fieldScopes, departments: ['field_ops'], name: 'tech-a' });
    techB = await caller(env, 'technician', { scopes: fieldScopes, departments: ['field_ops'], name: 'tech-b' });
    lead = await caller(env, 'department_lead', { scopes: fieldScopes, departments: ['splicing'], name: 'splice-lead' });
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    crewA = await makeCrew(env, admin, 'crew-a', utility, [techA.clientId]);
  });
  afterAll(() => env.close());

  const bookedJob = async () => {
    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point() })).json();
    await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crewA, ...slot() });
    return (await dispatcher.req('GET', `/jobs/${job.id}`)).json();
  };
  const ifMatch = (v: number) => ({ 'if-match': `"${v}"` });

  it('a tech fills in job details on their own booked job, but not priority, and not on other crews\' jobs', async () => {
    const job = await bookedJob();
    const details = await techA.req('PATCH', `/jobs/${job.id}`, { customData: { ont_serial: 'ONT-1234' } }, ifMatch(job.version));
    expect(details.statusCode).toBe(200);
    const pri = await techA.req('PATCH', `/jobs/${job.id}`, { priority: 'emergency' }, ifMatch(details.json().version));
    expect(pri.statusCode).toBe(403);
    expect(pri.json().title).toContain('priority');
    const other = await techB.req('PATCH', `/jobs/${job.id}`, { description: 'not mine' }, ifMatch(details.json().version));
    expect(other.statusCode).toBe(403);
  });

  it('a tech can lift a hold they added, but not one the office or workflow put on', async () => {
    const job = await bookedJob();
    const mine = (await techA.req('POST', `/jobs/${job.id}/holds`, { type: 'customer_unavailable', reason: 'Nobody home' })).json();
    const office = (await dispatcher.req('POST', `/jobs/${job.id}/holds`, { type: 'locate_pending' })).json();

    const refused = await techA.req('POST', `/jobs/${job.id}/holds/clear`, { types: ['locate_pending'] });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().title).toContain('locate pending');
    // Asking for both at once is refused as a whole: nothing is cleared.
    expect((await techA.req('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [mine.id, office.id] })).statusCode).toBe(403);
    expect((await techA.req('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [mine.id] })).statusCode).toBe(200);
    expect((await dispatcher.req('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [office.id] })).statusCode).toBe(200);

    expect((await techB.req('POST', `/jobs/${job.id}/holds`, { type: 'weather' })).statusCode).toBe(403);
  });

  it('a department lead only edits jobs in their own departments', async () => {
    const job = await bookedJob(); // a new drop install sits with field_ops
    const res = await lead.req('PATCH', `/jobs/${job.id}`, { priority: 'high' }, ifMatch(job.version));
    expect(res.statusCode).toBe(403);
  });

  it('a department lead only books, moves or cancels crews on jobs in their own departments', async () => {
    const job = await bookedJob(); // with scheduling once booked; the lead is splicing
    const booking = (await dispatcher.req('GET', `/jobs/${job.id}/assignments`)).json().items[0];
    const book = await lead.req('POST', `/jobs/${job.id}/assignments`, { crewId: crewA, ...slot(48) });
    expect(book.statusCode).toBe(403);
    expect(book.json().title).toContain('not your department');
    const move = await lead.req('PATCH', `/assignments/${booking.id}`, { ...slot(72) }, ifMatch(booking.version));
    expect(move.statusCode).toBe(403);
    const cancel = await lead.req('PATCH', `/assignments/${booking.id}`, { status: 'cancelled' }, ifMatch(booking.version));
    expect(cancel.statusCode).toBe(403);

    const ownLead = await caller(env, 'department_lead', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], departments: ['scheduling'], name: 'scheduling-lead' });
    const ok = await ownLead.req('PATCH', `/assignments/${booking.id}`, { ...slot(72) }, ifMatch(booking.version));
    expect(ok.statusCode).toBe(200);
  });
});
