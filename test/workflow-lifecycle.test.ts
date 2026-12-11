import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';

const definition = {
  initialStage: 'new',
  stages: [
    { key: 'new', name: 'New', category: 'open', department: 'field_ops' },
    { key: 'working', name: 'Working', category: 'active', department: 'field_ops' },
    { key: 'done', name: 'Done', category: 'done' },
  ],
  transitions: [
    { key: 'start', name: 'Start', from: ['new'], to: 'working' },
    { key: 'finish', name: 'Finish', from: ['working'], to: 'done' },
  ],
};

describe('adding and removing workflows and job types', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], name: 'dispatch' });
  });
  afterAll(async () => env.close());

  const keys = async () => (await admin.req('GET', '/workflows')).json().items.map((w: { key: string }) => w.key);

  it('creates a workflow from nothing, gives it a job type, and refuses to delete it once used', async () => {
    expect((await admin.req('PUT', '/workflows/pole_inspection/draft', { name: 'Pole inspection', definition })).statusCode).toBe(200);
    expect((await admin.req('POST', '/workflows/pole_inspection/draft/publish')).statusCode).toBe(200);
    const jt = await admin.req('POST', '/job-types', { key: 'pole_inspection', name: 'Pole inspection', workflowKey: 'pole_inspection' });
    expect(jt.statusCode).toBe(201);
    const job = await dispatcher.req('POST', '/jobs', { jobType: 'pole_inspection', title: 'Inspect pole 114', location: point() });
    expect(job.statusCode).toBe(201);

    const del = await admin.req('DELETE', '/workflows/pole_inspection');
    expect(del.statusCode).toBe(409);
    expect(del.json()).toMatchObject({ code: 'workflow_in_use', details: { jobs: 1, jobTypes: ['pole_inspection'] } });
    expect((await admin.req('DELETE', '/job-types/pole_inspection')).json().code).toBe('job_type_in_use');
  });

  it('retires a workflow: no new jobs, running jobs carry on, and restore undoes it', async () => {
    const running = (await dispatcher.req('POST', '/jobs', { jobType: 'pole_inspection', title: 'Inspect pole 115', location: point() })).json();
    expect((await dispatcher.req('POST', '/workflows/pole_inspection/retire')).statusCode).toBe(403);

    const retired = await admin.req('POST', '/workflows/pole_inspection/retire');
    expect(retired.statusCode).toBe(200);
    expect(retired.json()).toMatchObject({ retiredVersions: [1], deactivatedJobTypes: ['pole_inspection'], openJobs: 2 });
    expect((await admin.req('GET', '/job-types/pole_inspection')).json().active).toBe(false);
    expect((await dispatcher.req('POST', '/jobs', { jobType: 'pole_inspection', title: 'Too late', location: point() })).statusCode).toBe(422);
    // The job that was already running still moves through its workflow.
    expect((await dispatcher.req('POST', `/jobs/${running.id}/transitions`, { transition: 'start' })).statusCode).toBe(200);
    expect((await admin.req('POST', '/workflows/pole_inspection/retire')).json().code).toBe('not_published');

    const restored = await admin.req('POST', '/workflows/pole_inspection/restore');
    expect(restored.json()).toMatchObject({ restoredVersions: [1] });
    await admin.req('PATCH', '/job-types/pole_inspection', { active: true });
    expect((await dispatcher.req('POST', '/jobs', { jobType: 'pole_inspection', title: 'Back on', location: point() })).statusCode).toBe(201);

    const history = (await admin.req('GET', '/events?types=workflow.*')).json();
    const types = (history.items ?? history.events ?? []).map((e: { type: string }) => e.type);
    expect(types).toEqual(expect.arrayContaining(['workflow.retired', 'workflow.restored']));
  });

  it('deletes a workflow and a job type that were never used', async () => {
    await admin.req('PUT', '/workflows/trial_flow/draft', { name: 'Trial', definition });
    expect(await keys()).toContain('trial_flow'); // a draft-only workflow shows in the list
    expect((await admin.req('DELETE', '/workflows/trial_flow')).statusCode).toBe(204);
    expect(await keys()).not.toContain('trial_flow');
    expect((await admin.req('DELETE', '/workflows/trial_flow')).statusCode).toBe(404);

    await admin.req('POST', '/job-types', { key: 'pole_survey', name: 'Pole survey', workflowKey: 'pole_inspection' });
    expect((await admin.req('DELETE', '/job-types/pole_survey')).statusCode).toBe(204);
    expect((await admin.req('GET', '/job-types/pole_survey')).statusCode).toBe(404);
  });

  it('will not delete a job type that a workflow creates as child jobs', async () => {
    // fiber_splicing is created as a child job by the seeded FTTH build project workflow.
    const res = await admin.req('DELETE', '/job-types/fiber_splicing');
    expect(res.statusCode).toBe(409);
    expect(res.json().details.workflows).toContain('ftth_project');
  });
});
