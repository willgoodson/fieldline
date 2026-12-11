import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

describe('GET /me/work: a field user\'s day', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, tech: Caller, loneTech: Caller, acmeOffice: Caller, acmeTech: Caller;
  let utility: string, acme: string;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    const scopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    dispatcher = await caller(env, 'dispatcher', { scopes, name: 'dispatch' });
    // Drop installs start in the scheduling department, so that is the department this tech "picks up" from.
    tech = await caller(env, 'technician', { scopes, departments: ['scheduling'], name: 'crew-tech' });
    loneTech = await caller(env, 'technician', { scopes, departments: [], name: 'no-crew-tech' });
    utility = await orgId(env.db, 'utility', 'internal');
    acme = await orgId(env.db, 'acme');
    acmeOffice = await caller(env, 'contractor', { scopes, orgId: acme, name: 'acme-office' });
    acmeTech = await caller(env, 'contractor', { scopes, orgId: acme, name: 'acme-tech' });
  });
  afterAll(async () => env.close());

  const newJob = async (title: string, extra: Record<string, unknown> = {}) =>
    (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title, location: point(), ...extra })).json();

  it('returns my crews, their bookings with the full job, and other open work for my departments', async () => {
    const crew = await makeCrew(env, admin, 'mw-north', utility, [tech.clientId]);
    const otherCrew = await makeCrew(env, admin, 'mw-south', utility, []);
    const booked = await newJob('Booked to my crew');
    const elsewhere = await newJob('Booked to another crew');
    const unbooked = await newJob('Nobody booked yet', { priority: 'high' });
    await dispatcher.req('POST', `/jobs/${booked.id}/assignments`, { crewId: crew, ...slot(2) });
    await dispatcher.req('POST', `/jobs/${elsewhere.id}/assignments`, { crewId: otherCrew, ...slot(2) });

    const res = await tech.req('GET', '/me/work');
    expect(res.statusCode).toBe(200);
    const work = res.json();
    expect(work.crews).toEqual([expect.objectContaining({ id: crew, name: 'mw-north', department: 'field_ops', isLead: false })]);
    expect(work.bookings).toHaveLength(1);
    expect(work.bookings[0]).toMatchObject({ jobId: booked.id, crew: { id: crew }, status: 'scheduled' });
    // The full job comes with the booking: stage name and the SLA clock the field app shows.
    expect(work.bookings[0].job).toMatchObject({ id: booked.id, number: booked.number, stage: { key: 'received', name: 'Received' } });
    expect(work.bookings[0].job.stage.slaDueAt).toEqual(expect.any(String));

    const open = work.openJobs.map((j: { id: string }) => j.id);
    expect(open).toContain(unbooked.id);
    expect(open).toContain(elsewhere.id); // booked to someone else's crew, still open in my department
    expect(open).not.toContain(booked.id); // already in my bookings
    expect(open.indexOf(unbooked.id)).toBeLessThan(open.indexOf(elsewhere.id)); // high priority first
  });

  it('gives a tech on no crew an empty day rather than everyone\'s work', async () => {
    const work = (await loneTech.req('GET', '/me/work')).json();
    expect(work.crews).toEqual([]);
    expect(work.bookings).toEqual([]);
    expect(work.openJobs).toEqual([]);
  });

  it('scopes contractors to their company: crew members see their crew, the office sees every company crew', async () => {
    const acmeCrew = await makeCrew(env, admin, 'acme-1', acme, [acmeTech.clientId]);
    const acmeCrew2 = await makeCrew(env, admin, 'acme-2', acme, []);
    const job1 = await newJob('Acme bore', { assignedOrgId: acme });
    const job2 = await newJob('Acme aerial', { assignedOrgId: acme });
    const notAcme = await newJob('Utility only');
    await dispatcher.req('POST', `/jobs/${job1.id}/assignments`, { crewId: acmeCrew, ...slot(3) });
    await dispatcher.req('POST', `/jobs/${job2.id}/assignments`, { crewId: acmeCrew2, ...slot(3) });

    const mine = (await acmeTech.req('GET', '/me/work')).json();
    expect(mine.crews.map((c: { id: string }) => c.id)).toEqual([acmeCrew]);
    expect(mine.bookings.map((b: { jobId: string }) => b.jobId)).toEqual([job1.id]);
    expect(mine.openJobs.map((j: { id: string }) => j.id)).toEqual([job2.id]);

    const office = (await acmeOffice.req('GET', '/me/work')).json();
    expect(office.crews.map((c: { id: string }) => c.id).sort()).toEqual([acmeCrew, acmeCrew2].sort());
    expect(office.bookings.map((b: { jobId: string }) => b.jobId).sort()).toEqual([job1.id, job2.id].sort());
    const everything = [...office.bookings.map((b: { jobId: string }) => b.jobId), ...office.openJobs.map((j: { id: string }) => j.id)];
    expect(everything).not.toContain(notAcme.id);
  });

  it('rejects a bad range', async () => {
    expect((await tech.req('GET', '/me/work?from=2027-01-10T00:00:00Z&to=2027-01-01T00:00:00Z')).statusCode).toBe(400);
    expect((await tech.req('GET', '/me/work?from=2027-01-01T00:00:00Z&to=2027-03-01T00:00:00Z')).statusCode).toBe(400);
  });
});
