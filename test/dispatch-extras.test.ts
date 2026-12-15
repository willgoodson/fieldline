import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

describe('dispatch: moving work between companies, and T&M lists', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, techA: Caller, techB: Caller, contractor: Caller;
  let crewA: string, crewB: string, acmeCrew: string, acme: string;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
    const fieldScopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    techA = await caller(env, 'technician', { scopes: fieldScopes, name: 'tech-a' });
    techB = await caller(env, 'technician', { scopes: fieldScopes, name: 'tech-b' });
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    acme = await orgId(env.db, 'acme');
    contractor = await caller(env, 'contractor', { orgId: acme, scopes: fieldScopes, name: 'acme-tech' });
    crewA = await makeCrew(env, admin, 'crew-a', utility, [techA.clientId]);
    crewB = await makeCrew(env, admin, 'crew-b', utility, [techB.clientId]);
    acmeCrew = await makeCrew(env, admin, 'acme-1', acme, [contractor.clientId]);
  });
  afterAll(() => env.close());

  const newJob = async () => (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point() })).json();

  it('moving a booking to another company\'s crew asks first, then moves the job with it', async () => {
    const job = await newJob();
    const a = (await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crewA, ...slot() })).json().assignment;
    const ifMatch = { 'if-match': `"${a.version}"` };

    const refused = await dispatcher.req('PATCH', `/assignments/${a.id}`, { crewId: acmeCrew }, ifMatch);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'org_mismatch', details: { crewOrgId: acme } });
    expect((await contractor.req('GET', `/jobs/${job.id}`)).statusCode).toBe(404);

    const moved = await dispatcher.req('PATCH', `/assignments/${a.id}`, { crewId: acmeCrew, reassignOrg: true }, ifMatch);
    expect(moved.statusCode).toBe(200);
    expect(moved.json().assignment.crewId).toBe(acmeCrew);
    expect((await contractor.req('GET', `/jobs/${job.id}`)).json().assignedOrgId).toBe(acme);
    // Crew members can't re-plan, reassignOrg included.
    expect((await contractor.req('PATCH', `/assignments/${a.id}`, { reassignOrg: true }, { 'if-match': `"${moved.json().assignment.version}"` })).statusCode).toBe(403);
  });

  it('cancelling a job cancels its bookings that have not started, and leaves a crew on site alone', async () => {
    const job = await newJob();
    const later = (await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crewA, ...slot(48, 2) })).json().assignment;
    const now = (await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crewB, ...slot(1, 2) })).json().assignment;
    await env.db.query(`UPDATE assignments SET status = 'on_site' WHERE id = $1`, [now.id]);
    const res = await dispatcher.req('POST', `/jobs/${job.id}/transitions`, { transition: 'cancel', input: { cancel_reason: 'customer withdrew' } });
    expect(res.statusCode).toBe(200);
    const { rows } = await env.db.query('SELECT id, status FROM assignments WHERE job_id = $1', [job.id]);
    const status = Object.fromEntries(rows.map((r: { id: string; status: string }) => [r.id, r.status]));
    expect(status).toEqual({ [later.id]: 'cancelled', [now.id]: 'on_site' });
    const ev = await env.db.query(`SELECT data FROM events WHERE job_id = $1 AND type = 'assignment.cancelled'`, [job.id]);
    expect(ev.rows.map((r: { data: { assignment: { id: string } } }) => r.data.assignment.id)).toEqual([later.id]);
  });

  it('an in-house tech sees their own and their crew\'s T&M, newest first; reviewers see everything', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const jobA = await newJob();
    const jobB = await newJob();
    await dispatcher.req('POST', `/jobs/${jobA.id}/assignments`, { crewId: crewA, ...slot() });
    await dispatcher.req('POST', `/jobs/${jobB.id}/assignments`, { crewId: crewB, ...slot() });
    const first = (await techA.req('POST', `/jobs/${jobA.id}/usage`, { workDate: today, crewId: crewA, code: 'UNIT-BORE-FT', quantity: 10 })).json();
    const second = (await techA.req('POST', `/jobs/${jobA.id}/usage`, { workDate: today, crewId: crewA, code: 'UNIT-BORE-FT', quantity: 20 })).json();
    const other = (await techB.req('POST', `/jobs/${jobB.id}/usage`, { workDate: today, crewId: crewB, code: 'UNIT-BORE-FT', quantity: 30 })).json();
    expect(first.id && second.id && other.id).toBeTruthy();

    const mine = (await techA.req('GET', '/usage?order=newest')).json().items.map((u: { id: string }) => u.id);
    expect(mine).toEqual([second.id, first.id]);
    expect((await techA.req('GET', `/usage?submittedBy=me`)).json().items).toHaveLength(2);

    const all = (await dispatcher.req('GET', '/usage?status=submitted')).json().items.map((u: { id: string }) => u.id);
    expect(all).toEqual(expect.arrayContaining([first.id, second.id, other.id]));
    const page = (await dispatcher.req('GET', `/usage?order=newest&limit=1&cursor=${other.id}`)).json().items;
    expect(page[0].id < other.id).toBe(true);
  });
});
