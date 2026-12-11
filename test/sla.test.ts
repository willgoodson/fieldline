import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, eventTypes, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';
import { notifyBreaches } from '../src/sla/clock.js';

describe('Phase 4: SLA clock and reports', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, contractor: Caller, analyst: Caller;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
    analyst = await caller(env, 'service', { scopes: ['jobs:read', 'reports:read'], name: 'bi-service' });
    contractor = await caller(env, 'contractor', { orgId: await orgId(env.db, 'acme'), scopes: ['jobs:read', 'reports:read'] });
  });
  afterAll(() => env.close());

  const dueAt = async (id: string) => (await env.db.query<{ sla_due_at: Date }>('SELECT sla_due_at FROM jobs WHERE id = $1', [id])).rows[0]!.sla_due_at;
  /** Moves a job's clock as if `hours` had passed, so tests need not wait. */
  const ageStint = (id: string, hours: number) =>
    env.db.query(
      `WITH j AS (UPDATE jobs SET stage_entered_at = stage_entered_at - make_interval(secs => $2), sla_due_at = sla_due_at - make_interval(secs => $2),
                    sla_paused_at = sla_paused_at - make_interval(secs => $2) WHERE id = $1 RETURNING id)
       UPDATE job_stage_history SET entered_at = entered_at - make_interval(secs => $2), sla_due_at = sla_due_at - make_interval(secs => $2)
       WHERE job_id = $1 AND exited_at IS NULL`,
      [id, hours * 3600],
    );

  it('records a stint per stage, including the first one', async () => {
    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point() })).json();
    const history = (await dispatcher.req('GET', `/jobs/${job.id}/stage-history`)).json().items;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ stage: 'received', department: 'scheduling', exitedAt: null, breached: null, hoursOnHold: 0 });
    expect(history[0].slaDueAt).toBe(job.stage.slaDueAt);
  });

  it('pauses the clock while on hold and pushes the due time out when the hold clears', async () => {
    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point() })).json();
    const before = await dueAt(job.id);
    expect((await dispatcher.req('POST', `/jobs/${job.id}/holds`, { type: 'customer_unavailable' })).statusCode).toBe(201);
    const paused = await env.db.query('SELECT sla_paused_at FROM jobs WHERE id = $1', [job.id]);
    expect(paused.rows[0].sla_paused_at).not.toBeNull();

    // Two hours pass on hold.
    await env.db.query(`UPDATE jobs SET sla_paused_at = sla_paused_at - interval '2 hours' WHERE id = $1`, [job.id]);
    // A second hold does not restart the pause.
    await dispatcher.req('POST', `/jobs/${job.id}/holds`, { type: 'weather' });
    await dispatcher.req('POST', `/jobs/${job.id}/holds/clear`, { types: ['weather'] });
    expect((await dueAt(job.id)).getTime()).toBe(before.getTime());

    await dispatcher.req('POST', `/jobs/${job.id}/holds/clear`, { types: ['customer_unavailable'] });
    const shifted = (await dueAt(job.id)).getTime() - before.getTime();
    expect(shifted).toBeGreaterThanOrEqual(2 * 3600_000);
    expect(shifted).toBeLessThan(2 * 3600_000 + 60_000);
    const history = (await dispatcher.req('GET', `/jobs/${job.id}/stage-history`)).json().items;
    expect(history[0].hoursOnHold).toBeCloseTo(2, 1);
    expect(new Date(history[0].slaDueAt).getTime()).toBe((await dueAt(job.id)).getTime());
  });

  it('announces a breach once, only while the clock is running, and marks the stint breached when it ends', async () => {
    const cut = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_cut', title: 'Cut on FM 2222', location: point() })).json();
    const onHold = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_cut', title: 'Cut on hold', location: point() })).json();
    await dispatcher.req('POST', `/jobs/${onHold.id}/holds`, { type: 'weather' });
    await ageStint(cut.id, 1);
    await ageStint(onHold.id, 1);

    expect(await notifyBreaches(env.db)).toBe(1);
    expect(await notifyBreaches(env.db)).toBe(0);
    expect(await eventTypes(env.db, cut.id)).toContain('job.sla_breached');
    expect(await eventTypes(env.db, onHold.id)).not.toContain('job.sla_breached');
    const ev = (await admin.req('GET', `/events?jobId=${cut.id}&types=job.sla_breached`)).json().events.find((e: { type: string }) => e.type === 'job.sla_breached');
    expect(ev.data).toMatchObject({ stage: 'reported', department: 'noc' });
    expect(ev.data.overdueMinutes).toBeGreaterThanOrEqual(29);

    // The emergency alert goes to the booked crew, so a crew is booked first.
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    await dispatcher.req('POST', `/jobs/${cut.id}/assignments`, { crewId: await makeCrew(env, admin, 'sla-crew', utility), ...slot(1) });
    const moved = await dispatcher.req('POST', `/jobs/${cut.id}/transitions`, { transition: 'dispatch' });
    expect(moved.statusCode).toBe(200);
    const history = (await dispatcher.req('GET', `/jobs/${cut.id}/stage-history`)).json().items;
    expect(history.map((h: { stage: string; breached: boolean | null; exitedBy: string | null }) => [h.stage, h.breached, h.exitedBy]))
      .toEqual([['reported', true, 'dispatch'], ['dispatched', null, null]]);
    // The new stage has its own clock: no breach yet.
    expect(await notifyBreaches(env.db)).toBe(0);
  });

  it('reports breach rates and working time, excluding time on hold', async () => {
    const res = await analyst.req('GET', '/reports/sla?groupBy=stage');
    expect(res.statusCode).toBe(200);
    const reported = res.json().items.find((i: { key: string }) => i.key === 'reported');
    expect(reported).toMatchObject({ stints: 1, withSla: 1, breached: 1, breachRate: 1 });
    expect(reported.medianWorkingHours).toBeCloseTo(1, 1);

    const byDept = (await analyst.req('GET', '/reports/sla?department=noc')).json();
    expect(byDept.groupBy).toBe('department');
    expect(byDept.items.map((i: { key: string }) => i.key)).toEqual(['noc']);

    const bad = await analyst.req('GET', '/reports/sla?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z');
    expect(bad.statusCode).toBe(400);
  });

  it('lists work at risk, running clocks first', async () => {
    const items = (await analyst.req('GET', '/reports/sla/at-risk?withinHours=1')).json().items;
    const titles = items.map((i: { title: string }) => i.title);
    expect(titles).toContain('Cut on hold');
    const held = items.find((i: { title: string }) => i.title === 'Cut on hold');
    // It went on hold with 30 minutes left, so its frozen clock still shows 30 minutes.
    expect(held).toMatchObject({ paused: true, overdue: false, minutesLeft: 30, openHoldTypes: ['weather'] });
    expect(items.at(-1).paused).toBe(true);
  });

  it('counts throughput per day', async () => {
    const res = (await analyst.req('GET', '/reports/throughput?interval=day&jobType=fiber_cut')).json();
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ jobType: 'fiber_cut', created: 2, completed: 0 });
  });

  it('exports incrementally as NDJSON, with the event sequence as the cursor', async () => {
    const lines = (body: string) => body.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const first = await analyst.req('GET', '/exports/jobs?after=0');
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toContain('application/x-ndjson');
    expect(first.headers['x-has-more']).toBe('false');
    const jobs = lines(first.body);
    expect(jobs.map((j) => j.title).sort()).toEqual(['Cut on FM 2222', 'Cut on hold', 'Drop', 'Drop']);
    const cursor = Number(first.headers['x-next-cursor']);

    // Nothing changed: an empty page with the same cursor.
    const idle = await analyst.req('GET', `/exports/jobs?after=${cursor}`);
    expect(idle.body).toBe('');
    expect(Number(idle.headers['x-next-cursor'])).toBe(cursor);

    // One job changes: only it comes back, with its current state and stints.
    const cut = jobs.find((j) => j.title === 'Cut on FM 2222');
    await dispatcher.req('POST', `/jobs/${cut.id}/transitions`, { transition: 'arrive' });
    const changed = lines((await analyst.req('GET', `/exports/jobs?after=${cursor}`)).body);
    expect(changed.map((j) => [j.id, j.stage.key])).toEqual([[cut.id, 'on_site']]);
    const stints = lines((await analyst.req('GET', `/exports/stage_history?after=${cursor}`)).body);
    expect(stints.map((h) => [h.stage, h.breached, h.workflow_key])).toEqual([['reported', true, 'fiber_cut'], ['dispatched', false, 'fiber_cut'], ['on_site', null, 'fiber_cut']]);

    // Small pages walk the whole log.
    let after = 0, pages = 0, events = 0;
    for (;;) {
      const page = await analyst.req('GET', `/exports/events?after=${after}&limit=5`);
      events += lines(page.body).length;
      after = Number(page.headers['x-next-cursor']);
      pages++;
      if (page.headers['x-has-more'] !== 'true') break;
    }
    const { rows } = await env.db.query('SELECT count(*)::int AS n FROM events');
    expect(events).toBe(rows[0].n);
    expect(pages).toBeGreaterThan(1);
    expect((await contractor.req('GET', '/exports/jobs')).statusCode).toBe(403);
  });

  it('keeps reports internal and behind their scope', async () => {
    expect((await contractor.req('GET', '/reports/sla')).statusCode).toBe(403);
    expect((await dispatcher.req('GET', '/reports/sla')).statusCode).toBe(403);
  });
});
