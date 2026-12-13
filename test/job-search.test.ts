import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

describe('finding jobs and the job page API', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, techA: Caller, techB: Caller, otherCo: Caller, splicer: Caller, locator: Caller;
  let crewA: string, crewB: string;
  const fieldScopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
  const ifMatch = (v: number) => ({ 'if-match': `"${v}"` });

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: fieldScopes });
    techA = await caller(env, 'technician', { scopes: fieldScopes, departments: ['field_ops'], name: 'tech-a' });
    techB = await caller(env, 'technician', { scopes: fieldScopes, departments: ['field_ops'], name: 'tech-b' });
    splicer = await caller(env, 'technician', { scopes: fieldScopes, departments: ['splicing'], name: 'splicer' });
    locator = await caller(env, 'technician', { scopes: fieldScopes, departments: ['locates'], name: 'locator' });
    otherCo = await caller(env, 'contractor', { scopes: fieldScopes, orgId: await orgId(env.db, 'other-co'), name: 'other-co' });
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    crewA = await makeCrew(env, admin, 'crew-a', utility, [techA.clientId, splicer.clientId]);
    crewB = await makeCrew(env, admin, 'crew-b', utility, [techB.clientId]);
  });
  afterAll(() => env.close());

  const createJob = async (body: Record<string, unknown> = {}) => {
    const res = await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop install', location: point(), ...body });
    expect(res.statusCode).toBe(201);
    return res.json();
  };
  const list = async (c: Caller, query: string) => {
    const res = await c.req('GET', `/jobs?${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { items: { id: string; number: string; nextBooking?: unknown; stage: { slaDueAt: string | null } }[]; nextCursor: string | null };
  };

  it('q finds a job by its address and by an external ref id', async () => {
    const job = await createJob({
      title: 'Drop for a new subscriber',
      address: { line1: '4417 Quietwood Lane', city: 'Austin', state: 'TX' },
      externalRefs: [{ system: 'bss', externalId: 'SO-88231' }],
    });
    await createJob({ title: 'Something else', address: { line1: '12 Oak St' } });

    expect((await list(dispatcher, 'q=quietwood')).items.map((j) => j.id)).toEqual([job.id]);
    expect((await list(dispatcher, 'q=SO-88231')).items.map((j) => j.id)).toEqual([job.id]);
    expect((await list(dispatcher, 'q=so-882')).items.map((j) => j.id)).toEqual([job.id]);
    // Still matches number and title.
    expect((await list(dispatcher, `q=${job.number}`)).items.map((j) => j.id)).toEqual([job.id]);
    expect((await list(dispatcher, 'q=new%20subscriber')).items.map((j) => j.id)).toEqual([job.id]);

    // A later address change and a newly linked ref are searchable too.
    const patched = await dispatcher.req('PATCH', `/jobs/${job.id}`, { address: { line1: '9 Juniper Court', city: 'Austin' } }, ifMatch(job.version));
    expect(patched.statusCode).toBe(200);
    expect((await list(dispatcher, 'q=quietwood')).items).toHaveLength(0);
    expect((await list(dispatcher, 'q=juniper')).items.map((j) => j.id)).toEqual([job.id]);
    await dispatcher.req('POST', `/jobs/${job.id}/external-refs`, { system: 'gis', externalId: 'FEAT-77120' });
    expect((await list(dispatcher, 'q=FEAT-77120')).items.map((j) => j.id)).toEqual([job.id]);
    // LIKE wildcards are literal.
    expect((await list(dispatcher, 'q=%25')).items).toHaveLength(0);
  });

  it('sort=slaDue pages are stable: every job once, in order, with ties and no-SLA jobs last', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 13; i++) ids.push((await createJob({ title: `Sort test ${i}`, customData: {} })).id);
    // Ties on purpose (pairs share a due time), and two jobs with no SLA at all.
    const base = Date.now() + 3_600_000;
    for (const [i, id] of ids.entries()) {
      const due = i >= 11 ? null : new Date(base + Math.floor(i / 2) * 60_000);
      await env.db.query('UPDATE jobs SET sla_due_at = $2, title = $3 WHERE id = $1', [id, due, `Sort test ${i}`]);
    }
    const mine = new Set(ids);
    const seen: { id: string; due: string | null }[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await list(dispatcher, `q=Sort%20test&sort=slaDue&limit=4${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.items.map((j) => ({ id: j.id, due: j.stage.slaDueAt })));
      cursor = page.nextCursor;
      if (++pages === 2) {
        // A job changing between pages doesn't shift the rest of the listing.
        await env.db.query(`UPDATE jobs SET updated_at = now(), version = version + 1 WHERE id = $1`, [ids[9]]);
      }
    } while (cursor);
    expect(seen.filter((s) => mine.has(s.id)).length).toBe(13);
    expect(new Set(seen.map((s) => s.id)).size).toBe(seen.length);
    const dues = seen.map((s) => (s.due ? Date.parse(s.due) : Infinity));
    for (let i = 1; i < dues.length; i++) expect(dues[i]!).toBeGreaterThanOrEqual(dues[i - 1]!);
    expect(seen.slice(-2).every((s) => s.due === null)).toBe(true);

    // desc reverses it, and still puts no-SLA jobs last.
    const desc = await list(dispatcher, 'q=Sort%20test&sort=slaDue&order=desc&limit=200');
    expect(desc.items.slice(-2).every((j) => j.stage.slaDueAt === null)).toBe(true);
    expect(Date.parse(desc.items[0]!.stage.slaDueAt!)).toBe(Math.max(...dues.filter(Number.isFinite)));

    // A cursor from one sort is refused by another.
    const first = await list(dispatcher, 'q=Sort%20test&sort=slaDue&limit=2');
    expect((await dispatcher.req('GET', `/jobs?q=Sort%20test&sort=created&cursor=${first.nextCursor}`)).statusCode).toBe(400);
  });

  it('other sorts page without gaps too', async () => {
    for (const sort of ['created', 'updated', 'priority']) {
      const all = (await list(dispatcher, `sort=${sort}&limit=200`)).items.map((j) => j.id);
      const paged: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await list(dispatcher, `sort=${sort}&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
        paged.push(...page.items.map((j) => j.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(paged).toEqual(all);
    }
  });

  it('overdue, slaDueBefore, crewId and scheduled window filters, and include=nextBooking', async () => {
    const late = await createJob({ title: 'Late one' });
    const fine = await createJob({ title: 'On time' });
    await env.db.query(`UPDATE jobs SET sla_due_at = now() - interval '2 hours' WHERE id = $1`, [late.id]);
    await env.db.query(`UPDATE jobs SET sla_due_at = now() + interval '30 hours' WHERE id = $1`, [fine.id]);

    const overdue = (await list(dispatcher, 'overdue=true&limit=200')).items.map((j) => j.id);
    expect(overdue).toContain(late.id);
    expect(overdue).not.toContain(fine.id);
    const notOverdue = (await list(dispatcher, 'overdue=false&limit=200')).items.map((j) => j.id);
    expect(notOverdue).toContain(fine.id);
    expect(notOverdue).not.toContain(late.id);
    const soon = new Date(Date.now() + 4 * 3_600_000).toISOString();
    const dueSoon = (await list(dispatcher, `slaDueBefore=${encodeURIComponent(soon)}&limit=200`)).items.map((j) => j.id);
    expect(dueSoon).toContain(late.id);
    expect(dueSoon).not.toContain(fine.id);

    const window = slot(48, 2);
    const booked = (await dispatcher.req('POST', `/jobs/${fine.id}/assignments`, { crewId: crewA, ...window })).json();
    expect(booked.assignment.crewId).toBe(crewA);
    const onA = await list(dispatcher, `crewId=${crewA}&include=nextBooking`);
    expect(onA.items.map((j) => j.id)).toEqual([fine.id]);
    expect(onA.items[0]!.nextBooking).toMatchObject({ crewId: crewA, crewName: 'crew-a', status: 'scheduled', windowStart: window.windowStart });
    expect((await list(dispatcher, `crewId=${crewB}`)).items).toHaveLength(0);
    // Without include, there is no nextBooking key; with it, unbooked jobs get null.
    expect((await list(dispatcher, `crewId=${crewA}`)).items[0]).not.toHaveProperty('nextBooking');
    const lateRow = (await list(dispatcher, 'overdue=true&include=nextBooking&limit=200')).items.find((j) => j.id === late.id);
    expect(lateRow?.nextBooking).toBeNull();

    const from = new Date(Date.now() + 47 * 3_600_000).toISOString();
    const to = new Date(Date.now() + 49 * 3_600_000).toISOString();
    expect((await list(dispatcher, `scheduledFrom=${encodeURIComponent(from)}&scheduledTo=${encodeURIComponent(to)}`)).items.map((j) => j.id)).toEqual([fine.id]);
    const later = new Date(Date.now() + 72 * 3_600_000).toISOString();
    expect((await list(dispatcher, `scheduledFrom=${encodeURIComponent(later)}`)).items).toHaveLength(0);

    // A cancelled booking no longer counts.
    await dispatcher.req('PATCH', `/assignments/${booked.assignment.id}`, { status: 'cancelled' }, ifMatch(booked.assignment.version));
    expect((await list(dispatcher, `crewId=${crewA}`)).items).toHaveLength(0);
  });

  it('siteContact is set by the office, read by the booked tech, and hidden from another company', async () => {
    const job = await createJob({ siteContact: { name: '  Dana Ruiz ', phone: '512-555-0101', notes: null } });
    expect(job.siteContact).toEqual({ name: 'Dana Ruiz', phone: '512-555-0101', notes: null });
    const res = await dispatcher.req('PATCH', `/jobs/${job.id}`, { siteContact: { name: 'Dana Ruiz', phone: '512-555-0101', notes: 'Gate code 4471; dog in the yard' } }, ifMatch(job.version));
    expect(res.statusCode).toBe(200);
    expect(res.json().siteContact.notes).toBe('Gate code 4471; dog in the yard');
    const history = (await dispatcher.req('GET', `/jobs/${job.id}/history`)).json().events;
    expect(history.at(-1).data.changes).toHaveProperty('siteContact');

    await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crewA, ...slot() });
    const asTech = await techA.req('GET', `/jobs/${job.id}`);
    expect(asTech.statusCode).toBe(200);
    expect(asTech.json().siteContact.phone).toBe('512-555-0101');
    expect((await otherCo.req('GET', `/jobs/${job.id}`)).statusCode).toBe(404);
    expect((await list(otherCo, 'limit=200')).items.map((j) => j.id)).not.toContain(job.id);

    // Field roles can't change it (FIELD_EDITABLE is notes and details only).
    const current = asTech.json();
    const refused = await techA.req('PATCH', `/jobs/${job.id}`, { siteContact: { name: 'x', phone: null, notes: null } }, ifMatch(current.version));
    expect(refused.statusCode).toBe(403);
    // Unknown keys are refused; an empty contact clears it.
    expect((await dispatcher.req('PATCH', `/jobs/${job.id}`, { siteContact: { name: 'x', phone: null, notes: null, email: 'a@b' } }, ifMatch(current.version))).statusCode).toBe(400);
    const cleared = await dispatcher.req('PATCH', `/jobs/${job.id}`, { siteContact: { name: ' ', phone: '', notes: null } }, ifMatch(current.version));
    expect(cleared.json().siteContact).toBeNull();
  });

  it('a technician changes tasks only on jobs booked to their crew, and only in their own department', async () => {
    const job = await createJob({ title: 'Task rule' });
    const task = (await dispatcher.req('POST', `/jobs/${job.id}/tasks`, { department: 'field_ops', title: 'Check the pedestal' })).json();
    const spliceTask = (await dispatcher.req('POST', `/jobs/${job.id}/tasks`, { department: 'splicing', title: 'Splice the drop' })).json();
    const locateTask = (await dispatcher.req('POST', `/jobs/${job.id}/tasks`, { department: 'locates', title: 'Call in the 811 ticket' })).json();

    // Booked to crew A (a field_ops crew): a field_ops tech on another crew may not touch it.
    await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crewA, ...slot() });
    const refused = await techB.req('PATCH', `/tasks/${task.id}`, { status: 'in_progress' }, ifMatch(task.version));
    expect(refused.statusCode).toBe(403);
    expect(refused.json().title).toContain('crew booked');
    expect((await techB.req('POST', `/jobs/${job.id}/tasks`, { department: 'field_ops', title: 'Not my job' })).statusCode).toBe(403);
    const ok = await techA.req('PATCH', `/tasks/${task.id}`, { status: 'done' }, ifMatch(task.version));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('done');

    // On the crew's job, but another department's task.
    expect((await techA.req('PATCH', `/tasks/${spliceTask.id}`, { status: 'done' }, ifMatch(spliceTask.version))).statusCode).toBe(403);
    expect((await splicer.req('PATCH', `/tasks/${spliceTask.id}`, { status: 'done' }, ifMatch(spliceTask.version))).statusCode).toBe(200);

    // Department work nobody is booked for (no locates crew on the job) stays with that department's techs.
    expect((await techB.req('PATCH', `/tasks/${locateTask.id}`, { status: 'done' }, ifMatch(locateTask.version))).statusCode).toBe(403);
    expect((await locator.req('PATCH', `/tasks/${locateTask.id}`, { status: 'done' }, ifMatch(locateTask.version))).statusCode).toBe(200);

    // Crew B (field_ops) is booked on another job: techA (field_ops, not on crew B) can't change its field_ops tasks.
    const other = await createJob({ title: 'Other crew' });
    const otherTask = (await dispatcher.req('POST', `/jobs/${other.id}/tasks`, { department: 'field_ops', title: 'Hang the drop' })).json();
    await dispatcher.req('POST', `/jobs/${other.id}/assignments`, { crewId: crewB, ...slot() });
    expect((await techA.req('PATCH', `/tasks/${otherTask.id}`, { status: 'done' }, ifMatch(otherTask.version))).statusCode).toBe(403);
    expect((await techB.req('PATCH', `/tasks/${otherTask.id}`, { status: 'done' }, ifMatch(otherTask.version))).statusCode).toBe(200);

    // The office is not limited.
    const t2 = (await techA.req('POST', `/jobs/${job.id}/tasks`, { department: 'field_ops', title: 'Photo of the ONT' })).json();
    expect((await dispatcher.req('PATCH', `/tasks/${t2.id}`, { status: 'cancelled' }, ifMatch(t2.version))).statusCode).toBe(200);
  });

  it('PATCH clears nullable fields with null (not coerced to empty strings)', async () => {
    const parent = await createJob({ title: 'Parent' });
    const org = await orgId(env.db, 'clear-co');
    let job = await createJob({ title: 'Clearable', description: 'notes', siteContact: { name: 'A', phone: null, notes: null } });
    const patch = async (body: Record<string, unknown>) => {
      const res = await dispatcher.req('PATCH', `/jobs/${job.id}`, body, ifMatch(job.version));
      expect(res.statusCode, res.body).toBe(200);
      job = res.json();
      return job;
    };
    await patch({ assignedOrgId: org, parentId: parent.id });
    expect(job.assignedOrgId).toBe(org);
    expect(job.parentId).toBe(parent.id);
    await patch({ assignedOrgId: null, parentId: null, description: null, location: null, siteContact: null, address: null });
    expect(job).toMatchObject({ assignedOrgId: null, parentId: null, description: null, location: null, siteContact: null, address: null });
    // Task fields too: clearing a due date with null.
    const task = (await dispatcher.req('POST', `/jobs/${job.id}/tasks`, { department: 'field_ops', title: 'Due soon', dueAt: new Date(Date.now() + 3_600_000).toISOString(), assignee: null })).json();
    const cleared = await dispatcher.req('PATCH', `/tasks/${task.id}`, { dueAt: null, description: null }, ifMatch(task.version));
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toMatchObject({ dueAt: null, description: null, assignee: null });
    // And on create.
    const created = await createJob({ assignedOrgId: null, parentId: null, description: null });
    expect(created).toMatchObject({ assignedOrgId: null, parentId: null, description: null });
  });

  it('existing GET /jobs behaviour is unchanged', async () => {
    // Default: newest first by id, plain cursor.
    const all = (await list(dispatcher, 'limit=200')).items.map((j) => j.id);
    expect(all).toEqual([...all].sort().reverse());
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(dispatcher, `limit=7${cursor ? `&cursor=${cursor}` : ''}`);
      paged.push(...page.items.map((j) => j.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(paged).toEqual(all);
    expect(Buffer.from((await list(dispatcher, 'limit=1')).nextCursor!, 'base64url').toString()).toBe(all[0]);

    // The board's filters still work.
    const unbooked = (await list(dispatcher, 'hasAssignment=false&category=open,active&limit=200')).items.map((j) => j.id);
    const bookedJobs = (await list(dispatcher, 'hasAssignment=true&limit=200')).items.map((j) => j.id);
    expect(unbooked.some((id) => bookedJobs.includes(id))).toBe(false);
    expect((await list(dispatcher, 'jobType=drop_install&limit=1')).items).toHaveLength(1);
    expect((await list(dispatcher, 'jobType=fiber_cut')).items).toHaveLength(0);
    expect((await list(dispatcher, 'externalRef=bss:SO-88231')).items).toHaveLength(1);
    expect((await dispatcher.req('GET', '/jobs?externalRef=nope')).statusCode).toBe(400);
    expect((await dispatcher.req('GET', '/jobs?order=asc')).statusCode).toBe(400);
    const held = await createJob({ title: 'Held' });
    await dispatcher.req('POST', `/jobs/${held.id}/holds`, { type: 'weather' });
    expect((await list(dispatcher, 'onHold=true')).items.map((j) => j.id)).toEqual([held.id]);
    // Every job carries siteContact (null when unset).
    expect((await list(dispatcher, 'limit=1')).items[0]).toHaveProperty('siteContact');
  });
});
