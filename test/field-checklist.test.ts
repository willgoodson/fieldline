import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { caller, makeCrew, point, setupTestEnv, slot, upload, type Caller, type TestEnv } from './helpers.js';

// The field app's checklist: tasks created by the workflow for field_ops, ticked by the crew online or offline.
describe('field checklist', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, lead: Caller, tech: Caller;
  let crew: string;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
    lead = await caller(env, 'department_lead', { departments: ['qa'], scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
    tech = await caller(env, 'technician', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], departments: ['field_ops'], name: 'check-tech' });
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    crew = await makeCrew(env, admin, 'check-crew', utility, [tech.clientId]);
  });
  afterAll(() => env.close());

  const go = (c: Caller, jobId: string, transition: string, input?: object) =>
    c.req('POST', `/jobs/${jobId}/transitions`, { transition, ...(input ? { input } : {}) });

  /** A drop install booked to the tech's crew and started, so the install checklist exists. */
  async function startedInstall() {
    const job = (await dispatcher.req('POST', '/jobs', {
      jobType: 'drop_install', title: 'Checklist drop', location: point(),
      customData: { scheduled_date: '2026-12-22', appointment_window: 'am', install_method: 'aerial' },
    })).json();
    await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crew, ...slot(2) });
    expect((await go(dispatcher, job.id, 'schedule')).statusCode).toBe(200);
    expect((await go(dispatcher, job.id, 'ready_no_dig')).statusCode).toBe(200);
    expect((await go(tech, job.id, 'start_install')).json().stage.key).toBe('in_progress');
    return job.id as string;
  }
  const tasksOf = async (jobId: string) => (await tech.req('GET', `/jobs/${jobId}?include=tasks`)).json().tasks as
    { id: string; title: string; department: string; status: string; version: number; stage: string }[];

  it('start_install creates the field tasks once, even when the stage is re-entered', async () => {
    const jobId = await startedInstall();
    const titles = ['Mount ONT/NID', 'Place and bury drop', 'Light level at ONT', 'Customer walkthrough'];
    let tasks = await tasksOf(jobId);
    expect(tasks.map((t) => t.title).sort()).toEqual([...titles].sort());
    expect(tasks.every((t) => t.department === 'field_ops' && t.status === 'open' && t.stage === 'in_progress')).toBe(true);

    // QA sends it back: in_progress is entered again, through qa_reject, not start_install.
    await tech.req('POST', `/jobs/${jobId}/forms`, { templateKey: 'site_safety', data: { crew_lead: 'J. Kim', ppe_worn: true, traffic_control: 'not_needed', overhead_hazards: false, underground_marked: 'not_applicable' } });
    for (const tag of ['nid', 'ont', 'drop_path']) await upload(tech, jobId, { tags: [tag] });
    // The crew's checklist is finished before the job leaves the field.
    for (const t of tasks) await tech.req('PATCH', `/tasks/${t.id}`, { status: 'done' }, { 'if-match': `"${t.version}"` });
    const toQa = await go(tech, jobId, 'submit_for_qa', { drop_length_ft: 120, ont_serial: 'ALCL0001', light_level_dbm: -18 });
    expect(toQa.json().stage.key).toBe('qa_review');
    expect((await go(lead, jobId, 'qa_reject', { qa_rejection_reason: 'redo the drop' })).json().stage.key).toBe('in_progress');
    tasks = await tasksOf(jobId);
    expect(tasks).toHaveLength(4);
  });

  it('a tech completes a field_ops task on a job booked to their crew', async () => {
    const jobId = await startedInstall();
    const [task] = await tasksOf(jobId);
    const res = await tech.req('PATCH', `/tasks/${task!.id}`, { status: 'done' }, { 'if-match': `"${task!.version}"` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'done', completedAt: expect.any(String) });
  });

  it("a tech can't complete another department's task", async () => {
    const jobId = await startedInstall();
    const other = (await dispatcher.req('POST', `/jobs/${jobId}/tasks`, { department: 'billing', title: 'Not yours' })).json();
    const res = await tech.req('PATCH', `/tasks/${other.id}`, { status: 'done' }, { 'if-match': `"${other.version}"` });
    expect(res.statusCode).toBe(403);
    const offline = (await tech.req('POST', '/sync/commands', {
      commands: [{ id: randomUUID(), type: 'updateTask', taskId: other.id, payload: { status: 'done' } }],
    })).json().results;
    expect(offline[0]).toMatchObject({ status: 'rejected', error: { status: 403 } });
  });

  it('an offline updateTask applies once', async () => {
    const jobId = await startedInstall();
    const [task] = await tasksOf(jobId);
    const commands = [{ id: randomUUID(), type: 'updateTask', taskId: task!.id, payload: { status: 'done' } }];
    const first = (await tech.req('POST', '/sync/commands', { commands })).json().results;
    expect(first[0]).toMatchObject({ status: 'applied', duplicate: false });
    const again = (await tech.req('POST', '/sync/commands', { commands })).json().results;
    expect(again[0]).toMatchObject({ status: 'applied', duplicate: true });
    const { rows } = await env.db.query(`SELECT count(*)::int AS n FROM events WHERE type = 'task.completed' AND job_id = $1`, [jobId]);
    expect(rows[0].n).toBe(1);
    expect((await tasksOf(jobId)).find((t) => t.id === task!.id)!.status).toBe('done');
  });

  it('fiber cut arrival creates the on-site checklist for field_ops', async () => {
    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_cut', title: 'Cut', location: point() })).json();
    await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crew, ...slot(1) });
    expect((await go(dispatcher, job.id, 'dispatch')).statusCode).toBe(200);
    expect((await go(tech, job.id, 'arrive')).json().stage.key).toBe('on_site');
    const field = (await tasksOf(job.id)).filter((t) => t.department === 'field_ops');
    expect(field.length).toBeGreaterThanOrEqual(2);
    expect(field.every((t) => t.stage === 'on_site')).toBe(true);
  });
});
