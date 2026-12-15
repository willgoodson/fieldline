import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, eventTypes, makeCrew, point, setupTestEnv, slot, upload, type Caller, type TestEnv } from './helpers.js';

/**
 * Design §7 scenario, driven only through the public API the way the BSS, the
 * 811 integration, dispatch, field techs, QA and billing would.
 */
describe('drop install, end to end', () => {
  let env: TestEnv;
  let bss: Caller, oneCall: Caller, dispatcher: Caller, locator: Caller, tech: Caller, qa: Caller, billing: Caller, reader: Caller;
  let jobId: string;

  beforeAll(async () => {
    env = await setupTestEnv();
    const svcScopes = ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read'];
    bss = await caller(env, 'service', { scopes: svcScopes, name: 'bss' });
    oneCall = await caller(env, 'service', { scopes: svcScopes, name: '811-adapter' });
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
    locator = await caller(env, 'technician', { scopes: ['jobs:read', 'jobs:write'], departments: ['locates'] });
    tech = await caller(env, 'technician', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], departments: ['field_ops'] });
    qa = await caller(env, 'department_lead', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], departments: ['qa'] });
    billing = await caller(env, 'department_lead', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], departments: ['billing'] });
    reader = await caller(env, 'read_only', { scopes: ['jobs:read'] });
  });
  afterAll(() => env.close());

  const transition = (c: Caller, transition: string, input?: object, extra: object = {}) =>
    c.req('POST', `/jobs/${jobId}/transitions`, { transition, ...(input ? { input } : {}), ...extra });

  it('BSS creates the job by its own order id (idempotent upsert)', async () => {
    const body = {
      jobType: 'drop_install',
      title: 'Drop install - 12 Oak St',
      location: point(),
      address: { line1: '12 Oak St', city: 'Austin', state: 'TX' },
      customData: { service_tier: '1G', install_method: 'underground' },
      snapshot: { orderStatus: 'open', plan: '1G' },
    };
    const created = await bss.req('PUT', '/jobs/by-external-ref/bss/SO-88231', body);
    expect(created.statusCode).toBe(201);
    const job = created.json();
    jobId = job.id;
    expect(job).toMatchObject({
      number: expect.stringMatching(/^JOB-\d{4}-\d{6}$/),
      stage: { key: 'received', category: 'open', department: 'scheduling' },
      workflow: { key: 'drop_install', version: 1 },
      priority: 'normal',
      externalRefs: [{ system: 'bss', externalId: 'SO-88231', snapshot: { orderStatus: 'open', plan: '1G' } }],
    });
    expect(job.stage.slaDueAt).not.toBeNull();
    expect(created.headers.etag).toBe('"1"');

    // Re-sending the same order updates rather than duplicates.
    const again = await bss.req('PUT', '/jobs/by-external-ref/bss/SO-88231', { ...body, title: 'Drop install - 12 Oak Street' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: jobId, title: 'Drop install - 12 Oak Street', version: 2 });

    const lookup = await reader.req('GET', '/jobs?externalRef=bss:SO-88231');
    expect(lookup.json().items.map((j: { id: string }) => j.id)).toEqual([jobId]);
  });

  it('dispatch books a field crew', async () => {
    const admin = await caller(env, 'admin');
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    const crewId = await makeCrew(env, admin, 'fo-crew-7', utility, [tech.clientId]);
    const booked = await dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId, ...slot(48, 3), estimatedMinutes: 120 });
    expect(booked.statusCode).toBe(201);
    expect(booked.json()).toMatchObject({ assignment: { status: 'scheduled', crewId }, conflicts: [] });
    // Booking the crew puts the job with the crew's org.
    expect((await reader.req('GET', `/jobs/${jobId}`)).json().assignedOrgId).toBe(utility);
  });

  it('scheduling needs no extra date: the booking is the schedule', async () => {
    // Without `advance` a booking leaves the job where it is; the step itself needs only the location and a booking.
    expect((await reader.req('GET', `/jobs/${jobId}`)).json().stage.key).toBe('received');
    const ok = await transition(dispatcher, 'schedule', { scheduled_date: '2026-12-14', appointment_window: 'am' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ stage: { key: 'scheduled' }, customData: { scheduled_date: '2026-12-14' } });
  });

  it('a booking with advance runs the onBooking step by itself', async () => {
    const admin = await caller(env, 'admin');
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    const other = await bss.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop install - 14 Oak Street', location: point(-97.74, 30.27) });
    expect(other.statusCode).toBe(201);
    const crewId = await makeCrew(env, admin, 'fo-crew-8', utility, []);
    const booked = await dispatcher.req('POST', `/jobs/${other.json().id}/assignments`, { crewId, ...slot(72, 2), advance: true });
    expect(booked.statusCode).toBe(201);
    expect(booked.json().transitioned).toBe('Schedule install');
    expect((await reader.req('GET', `/jobs/${other.json().id}`)).json().stage.key).toBe('scheduled');
  });

  it('custom data is validated against the job type schema', async () => {
    const res = await transition(dispatcher, 'reschedule', { scheduled_date: 'next tuesday' });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('invalid_custom_data');
  });

  it('an underground install cannot skip the locate', async () => {
    const res = await transition(dispatcher, 'ready_no_dig');
    expect(res.statusCode).toBe(409);
    expect(res.json().details.failures[0]).toMatchObject({ guard: 'fieldIn' });
  });

  it('requesting a locate adds a hold and a task for the locates department', async () => {
    const res = await transition(dispatcher, 'request_locate');
    expect(res.json()).toMatchObject({ stage: { key: 'locate_pending', department: 'locates' }, onHold: true, openHoldTypes: ['locate_pending'] });

    // Transition availability is evaluated for the caller, so ask as the dispatcher.
    const view = await dispatcher.req('GET', `/jobs/${jobId}?include=tasks,holds,transitions`);
    const body = view.json();
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0]).toMatchObject({ department: 'locates', status: 'open', stage: 'locate_pending' });
    const locatesComplete = body.transitions.find((t: { key: string }) => t.key === 'locates_complete');
    expect(locatesComplete.allowed).toBe(false);
    expect(locatesComplete.failures.map((f: { guard: string }) => f.guard)).toEqual(['noOpenHolds', 'tasksComplete']);
  });

  it('the 811 integration clears the hold; the locator completes the task', async () => {
    const cleared = await oneCall.req('POST', `/jobs/${jobId}/holds/clear`, { types: ['locate_pending'], note: '811 ticket 2412-0042 responded: clear' });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().cleared[0]).toMatchObject({ type: 'locate_pending', open: false });

    const task = (await reader.req('GET', `/jobs/${jobId}/tasks`)).json().items[0];
    // A field_ops tech may not touch a locates task.
    expect((await tech.req('PATCH', `/tasks/${task.id}`, { status: 'done' }, { 'if-match': `"${task.version}"` })).statusCode).toBe(403);
    const missingIfMatch = await locator.req('PATCH', `/tasks/${task.id}`, { status: 'done' });
    expect(missingIfMatch.statusCode).toBe(428);
    const done = await locator.req('PATCH', `/tasks/${task.id}`, { status: 'done' }, { 'if-match': `"${task.version}"` });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ status: 'done', completedAt: expect.any(String) });

    const res = await transition(dispatcher, 'locates_complete');
    expect(res.json().stage.key).toBe('ready');
  });

  it('the field tech installs; submitting for QA needs the readings', async () => {
    expect((await transition(tech, 'start_install')).json().stage.key).toBe('in_progress');
    const blocked = await transition(tech, 'submit_for_qa');
    expect(blocked.json().details.failures[0].details.missing).toEqual(['drop_length_ft', 'ont_serial', 'light_level_dbm']);

    // Field data recorded with optimistic concurrency.
    const current = await reader.req('GET', `/jobs/${jobId}`);
    const stale = await tech.req('PATCH', `/jobs/${jobId}`, { customData: { drop_length_ft: 180 } }, { 'if-match': '"1"' });
    expect(stale.statusCode).toBe(412);
    expect(stale.json().details.currentVersion).toBe(current.json().version);
    const patched = await tech.req('PATCH', `/jobs/${jobId}`, { customData: { drop_length_ft: 180, ont_serial: 'ALCL12345678' } }, { 'if-match': current.headers.etag as string });
    expect(patched.statusCode).toBe(200);

    const evidence = await transition(tech, 'submit_for_qa', { light_level_dbm: -18.4 });
    expect(evidence.json().details.failures.map((f: { guard: string }) => f.guard)).toEqual(['formSubmitted', 'tasksComplete', 'attachments']);

    // Site safety checklist and photos, as the field app would send them.
    const form = await tech.req('POST', `/jobs/${jobId}/forms`, {
      templateKey: 'site_safety',
      data: { crew_lead: 'R. Ortiz', ppe_worn: true, traffic_control: 'cones', overhead_hazards: false, underground_marked: 'yes' },
      capturedAt: new Date().toISOString(),
      location: point(),
    });
    expect(form.statusCode).toBe(201);
    for (const tag of ['nid', 'ont', 'drop_path']) {
      const { complete } = await upload(tech, jobId, { tags: [tag], filename: `${tag}.jpg` });
      expect(complete!.json()).toMatchObject({ status: 'stored', tags: [tag] });
    }

    // The install checklist the field app shows, ticked by the crew.
    const checklist = ((await tech.req('GET', `/jobs/${jobId}?include=tasks`)).json().tasks as { id: string; version: number; department: string }[])
      .filter((t) => t.department === 'field_ops');
    expect(checklist).toHaveLength(4);
    for (const t of checklist) expect((await tech.req('PATCH', `/tasks/${t.id}`, { status: 'done' }, { 'if-match': `"${t.version}"` })).statusCode).toBe(200);

    const submitted = await transition(tech, 'submit_for_qa', { light_level_dbm: -18.4 });
    expect(submitted.json()).toMatchObject({ stage: { key: 'qa_review', department: 'qa' } });
  });

  it('QA can reject with a reason, and only a QA lead can approve', async () => {
    expect((await transition(qa, 'qa_reject')).json().details.failures[0].guard).toBe('requiredInput');
    expect((await transition(qa, 'qa_reject', { qa_rejection_reason: 'photo of NID missing' })).json().stage.key).toBe('in_progress');
    expect((await transition(tech, 'submit_for_qa')).json().stage.key).toBe('qa_review');

    const techApprove = await transition(tech, 'qa_approve');
    expect(techApprove.statusCode).toBe(403);
    expect(techApprove.json().code).toBe('transition_forbidden');

    const approved = await transition(qa, 'qa_approve', undefined, { comment: 'Light level good' });
    expect(approved.json().stage).toMatchObject({ key: 'activation', department: 'billing' });
  });

  it('billing activates service, then the job closes', async () => {
    expect((await transition(billing, 'close')).json().details.failures[0].guard).toBe('tasksComplete');
    const tasks = (await reader.req('GET', `/jobs/${jobId}/tasks`)).json().items;
    const billingTask = tasks.find((t: { department: string }) => t.department === 'billing');
    await billing.req('PATCH', `/tasks/${billingTask.id}`, { status: 'done' }, { 'if-match': `"${billingTask.version}"` });

    const closed = await transition(billing, 'close');
    expect(closed.json()).toMatchObject({ stage: { key: 'closed', category: 'done', department: null }, closedAt: expect.any(String) });

    // Closed jobs are immutable through PATCH.
    const edit = await bss.req('PATCH', `/jobs/${jobId}`, { title: 'x' }, { 'if-match': closed.headers.etag as string });
    expect(edit.json().code).toBe('job_closed');
  });

  it('every step is in the audit history and the change feed', async () => {
    const types = await eventTypes(env.db, jobId);
    expect(types[0]).toBe('job.created');
    expect(types.at(-1)).toBe('job.completed');
    // schedule, request_locate, locates_complete, start_install, submit, reject, submit, approve, close
    expect(types.filter((t) => t === 'job.stage_changed')).toHaveLength(9);
    expect(types).toEqual(expect.arrayContaining([
      'hold.added', 'hold.cleared', 'task.created', 'task.completed', 'job.updated',
      'job.assigned', 'assignment.created', 'form.submitted', 'attachment.added',
    ]));

    const history = (await reader.req('GET', `/jobs/${jobId}/history?limit=500`)).json().events;
    const approval = history.find((e: { type: string; data: { transition?: string } }) => e.data.transition === 'qa_approve');
    expect(approval).toMatchObject({
      specversion: '1.0',
      subject: jobId,
      data: { actor: { clientId: qa.clientId, role: 'department_lead' }, from: 'qa_review', to: 'activation', comment: 'Light level good' },
    });

    const feed = await bss.req('GET', '/events?types=job.completed');
    expect(feed.json().events.map((e: { subject: string }) => e.subject)).toEqual([jobId]);
  });
});
