import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { caller, eventTypes, makeCrew, orgId, point, setupTestEnv, slot, upload, type Caller, type TestEnv } from './helpers.js';

const safety = { crew_lead: 'T. Nguyen', ppe_worn: true, traffic_control: 'cones', overhead_hazards: true, underground_marked: 'yes' };
const today = new Date().toISOString().slice(0, 10);

describe('Phase 3: build projects, dependencies, time & materials', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, permitLead: Caller, constructionLead: Caller, spliceLead: Caller, qaLead: Caller;
  let crewTech: Caller, contractor: Caller, otherContractor: Caller;
  let utility: string, acme: string, utilityCrew: string, acmeCrew: string;
  let projectId: string;
  const child: Record<string, { id: string; number: string }> = {};

  const fieldScopes = ['jobs:read', 'jobs:write', 'jobs:transition'];

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: [...fieldScopes, 'events:read'] });
    permitLead = await caller(env, 'department_lead', { scopes: fieldScopes, departments: ['permitting'], name: 'permit-lead' });
    constructionLead = await caller(env, 'department_lead', { scopes: fieldScopes, departments: ['construction'], name: 'construction-lead' });
    spliceLead = await caller(env, 'department_lead', { scopes: fieldScopes, departments: ['splicing'], name: 'splice-lead' });
    qaLead = await caller(env, 'department_lead', { scopes: fieldScopes, departments: ['qa'], name: 'qa-lead' });
    crewTech = await caller(env, 'technician', { scopes: fieldScopes, departments: ['construction', 'splicing', 'qa'], name: 'crew-tech' });
    utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    acme = await orgId(env.db, 'acme');
    const other = await orgId(env.db, 'other-co');
    contractor = await caller(env, 'contractor', { orgId: acme, scopes: fieldScopes, name: 'acme-foreman' });
    otherContractor = await caller(env, 'contractor', { orgId: other, scopes: fieldScopes, name: 'other-foreman' });
    utilityCrew = await makeCrew(env, admin, 'build-crew', utility, [crewTech.clientId], 'construction');
    acmeCrew = await makeCrew(env, admin, 'acme-boring', acme, [contractor.clientId], 'construction');
  });
  afterAll(() => env.close());

  const go = (c: Caller, jobId: string, transition: string, input?: object) => c.req('POST', `/jobs/${jobId}/transitions`, { transition, input });
  const failures = (res: { json: () => { details?: { failures: { message: string }[] } } }) => res.json().details?.failures.map((f) => f.message);

  describe('a project breaks into department work', () => {
    it('engineering hands off to permitting once the design facts are in', async () => {
      const created = await dispatcher.req('POST', '/jobs', {
        jobType: 'ftth_build', title: 'FTTH Area 12', location: { type: 'Polygon', coordinates: [[[-97.76, 30.26], [-97.74, 30.26], [-97.74, 30.28], [-97.76, 30.26]]] },
        customData: { area: 'Area 12' },
      });
      expect(created.statusCode).toBe(201);
      projectId = created.json().id;
      expect(created.json().stage).toMatchObject({ key: 'design', department: 'engineering' });

      expect(failures(await go(dispatcher, projectId, 'submit_permits'))).toEqual(['missing required fields: homes_passed, route_feet']);
      const ok = await go(dispatcher, projectId, 'submit_permits', { homes_passed: 412, route_feet: 9800 });
      expect(ok.json().stage.key).toBe('permitting');
      const tasks = (await dispatcher.req('GET', `/jobs/${projectId}?include=tasks`)).json().tasks;
      expect(tasks.map((t: { title: string }) => t.title)).toEqual(['File right-of-way permit', 'Pole attachment application']);
    });

    it('construction is released only when permits are in, and creates the work with its order', async () => {
      expect(failures(await go(dispatcher, projectId, 'release_construction'))).toEqual(['2 task(s) still open']);
      const tasks = (await permitLead.req('GET', `/jobs/${projectId}?include=tasks`)).json().tasks;
      for (const t of tasks) await permitLead.req('PATCH', `/tasks/${t.id}`, { status: 'done' }, { 'if-match': `"${t.version}"` });
      expect((await go(dispatcher, projectId, 'release_construction')).json().stage.key).toBe('construction');

      const children = (await dispatcher.req('GET', `/jobs?parentId=${projectId}&limit=50`)).json().items;
      expect(children.map((c: { jobType: string }) => c.jobType).sort()).toEqual(['acceptance_test', 'aerial_construction', 'fiber_splicing', 'underground_bore']);
      for (const c of children) {
        child[c.jobType] = { id: c.id, number: c.number };
        expect(c.title).toMatch(/– FTTH Area 12$/);
        expect(c.location.type).toBe('Polygon'); // inherited from the project
      }
      const splice = (await dispatcher.req('GET', `/jobs/${child.fiber_splicing!.id}/dependencies`)).json();
      expect(splice.dependsOn.map((d: { number: string }) => d.number).sort()).toEqual([child.underground_bore!.number, child.aerial_construction!.number].sort());
      expect(splice.blocking.map((d: { number: string }) => d.number)).toEqual([child.acceptance_test!.number]);
      expect(splice.ready).toBe(false);

      const rollup = (await dispatcher.req('GET', `/jobs/${projectId}/rollup`)).json();
      expect(rollup.children).toMatchObject({ total: 4, open: 4, done: 0, percentComplete: 0 });
      expect(rollup.children.byDepartment).toMatchObject({ construction: { open: 2 }, splicing: { open: 1 }, qa: { open: 1 } });
      expect(rollup.items.find((i: { jobType: string }) => i.jobType === 'acceptance_test').waitingOn).toEqual([child.fiber_splicing!.number]);
    });
  });

  describe('a contractor bores, records quantities, and gets paid only for approved work', () => {
    it('booking the contractor crew hands them the bore job, and only that', async () => {
      const bore = child.underground_bore!.id;
      expect((await dispatcher.req('POST', `/jobs/${bore}/assignments`, { crewId: acmeCrew, ...slot(2, 8) })).statusCode).toBe(201);
      expect((await go(dispatcher, bore, 'schedule')).json().stage.key).toBe('scheduled');
      expect((await contractor.req('GET', `/jobs/${bore}`)).statusCode).toBe(200);
      expect((await contractor.req('GET', `/jobs/${projectId}`)).statusCode).toBe(404);
      const deps = (await contractor.req('GET', `/jobs/${bore}/dependencies`)).json();
      expect(deps.blocking).toEqual([expect.objectContaining({ number: child.fiber_splicing!.number, title: null, stage: null })]);
    });

    it('the crew starts after the safety checklist and cannot submit without quantities and as-builts', async () => {
      const bore = child.underground_bore!.id;
      expect(failures(await go(contractor, bore, 'start_work'))).toEqual(["form 'site_safety' has not been submitted in this stage"]);
      await contractor.req('POST', `/jobs/${bore}/forms`, { templateKey: 'site_safety', data: safety });
      expect((await go(contractor, bore, 'start_work')).json().stage.key).toBe('in_progress');
      expect(failures(await go(contractor, bore, 'submit_work'))).toEqual([
        'needs 1 unit entry, has 0', 'needs 1 as_built(s), has 0', 'needs 2 photo(s), has 0',
      ]);
    });

    it('records time & materials, with offline retries de-duplicated', async () => {
      const bore = child.underground_bore!.id;
      const entry = (body: object) => contractor.req('POST', `/jobs/${bore}/usage`, { workDate: today, crewId: acmeCrew, ...body });
      const footage = await entry({ code: 'UNIT-BORE-FT', quantity: 640, clientEntryId: 'tablet-7-001' });
      expect(footage.statusCode).toBe(201);
      expect(footage.json()).toMatchObject({ kind: 'unit', unit: 'ft', quantity: 640, status: 'submitted', orgId: acme, stage: 'in_progress' });
      expect((await entry({ code: 'UNIT-BORE-FT', quantity: 640, clientEntryId: 'tablet-7-001' })).statusCode).toBe(200);
      expect((await entry({ code: 'LAB-FOREMAN', quantity: 9.5, worker: 'D. Ruiz' })).statusCode).toBe(201);
      expect((await entry({ code: 'EQ-DRILL', quantity: 7 })).statusCode).toBe(201);
      expect((await entry({ code: 'NOPE', quantity: 1 })).json().code).toBe('unknown_code');
      expect((await entry({ code: 'LAB-TECH', quantity: 1, crewId: utilityCrew })).statusCode).toBe(403); // not their crew
      expect((await entry({ code: 'LAB-TECH', quantity: 1, workDate: '2099-01-01' })).json().code).toBe('future_work_date');

      for (const name of ['bore-pit-1.jpg', 'bore-pit-2.jpg']) await upload(contractor, bore, { filename: name });
      await upload(contractor, bore, { kind: 'as_built', filename: 'redline.pdf', contentType: 'application/pdf' });
      expect((await go(contractor, bore, 'submit_work')).json().stage.key).toBe('review');
    });

    it('the department lead reviews; a rejected entry is corrected and resubmitted', async () => {
      const bore = child.underground_bore!.id;
      expect(failures(await go(constructionLead, bore, 'accept_work'))).toEqual(['3 time & material entries are waiting for review']);
      const items = (await constructionLead.req('GET', `/jobs/${bore}/usage`)).json().items;
      const drill = items.find((u: { code: string }) => u.code === 'EQ-DRILL');

      expect((await contractor.req('POST', `/usage/${drill.id}/review`, { decision: 'approve' })).statusCode).toBe(403);
      expect((await constructionLead.req('POST', `/usage/${drill.id}/review`, { decision: 'reject' })).json().code).toBe('note_required');
      const rejected = await constructionLead.req('POST', `/usage/${drill.id}/review`, { decision: 'reject', note: 'Drill was on site 6h per GPS log' });
      expect(rejected.json()).toMatchObject({ status: 'rejected', reviewNote: 'Drill was on site 6h per GPS log' });

      const fixed = await contractor.req('PATCH', `/usage/${drill.id}`, { quantity: 6 }, { 'if-match': `"${rejected.json().version}"` });
      expect(fixed.json()).toMatchObject({ status: 'submitted', quantity: 6, reviewNote: null });

      const bulk = (await constructionLead.req('POST', '/usage/review', { decision: 'approve', ids: [...items.map((u: { id: string }) => u.id), 'use_missing'] })).json();
      expect(bulk.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true, true, false]);
      expect((await contractor.req('PATCH', `/usage/${drill.id}`, { quantity: 1 }, { 'if-match': `"${bulk.results[2].entry.version}"` })).json().code).toBe('usage_locked');

      expect((await go(constructionLead, bore, 'accept_work')).json().stage.key).toBe('complete');
    });

    it('approved work is exported for pay, and each contractor sees only their own', async () => {
      const approved = (await admin.req('GET', `/usage?status=approved&orgId=${acme}`)).json().items;
      expect(approved.map((u: { code: string; quantity: number }) => `${u.code}:${u.quantity}`).sort()).toEqual(['EQ-DRILL:6', 'LAB-FOREMAN:9.5', 'UNIT-BORE-FT:640']);
      expect(approved[0].jobNumber).toBe(child.underground_bore!.number);
      expect((await contractor.req('GET', '/usage?status=approved')).json().items).toHaveLength(3);
      expect((await otherContractor.req('GET', '/usage')).json().items).toEqual([]);
      expect((await otherContractor.req('GET', `/usage?orgId=${acme}`)).json().items).toEqual([]);

      const page1 = (await admin.req('GET', '/usage?limit=2')).json();
      const page2 = (await admin.req('GET', `/usage?limit=2&cursor=${page1.nextCursor}`)).json();
      expect(page1.items).toHaveLength(2);
      expect(page2.items).toHaveLength(1);
      expect(page2.nextCursor).toBeNull();
    });
  });

  describe('hand-offs between departments', () => {
    it('splicing waits for aerial too, and is told when it can start', async () => {
      const splice = child.fiber_splicing!.id;
      await dispatcher.req('POST', `/jobs/${splice}/assignments`, { crewId: utilityCrew, ...slot(30, 6) });
      await go(dispatcher, splice, 'schedule');
      await crewTech.req('POST', `/jobs/${splice}/forms`, { templateKey: 'site_safety', data: safety });
      expect(failures(await go(crewTech, splice, 'start_work'))).toEqual([`waiting on ${child.aerial_construction!.number}`]);

      // Aerial crew does its part.
      const aerial = child.aerial_construction!.id;
      await dispatcher.req('POST', `/jobs/${aerial}/assignments`, { crewId: utilityCrew, ...slot(6, 8) });
      await go(dispatcher, aerial, 'schedule');
      await crewTech.req('POST', `/jobs/${aerial}/forms`, { templateKey: 'site_safety', data: safety });
      await go(crewTech, aerial, 'start_work');
      const strand = (await crewTech.req('POST', `/jobs/${aerial}/usage`, { code: 'UNIT-STRAND-FT', quantity: 3100, workDate: today, crewId: utilityCrew })).json();
      for (let i = 0; i < 2; i++) await upload(crewTech, aerial);
      await upload(crewTech, aerial, { kind: 'as_built', contentType: 'application/pdf', filename: 'aerial.pdf' });
      await go(crewTech, aerial, 'submit_work');
      await constructionLead.req('POST', `/usage/${strand.id}/review`, { decision: 'approve' });
      expect((await go(constructionLead, aerial, 'accept_work')).json().stage.key).toBe('complete');

      expect(await eventTypes(env.db, splice)).toContain('job.dependencies_met');
      expect((await dispatcher.req('GET', `/jobs/${splice}/dependencies`)).json().ready).toBe(true);
      // The safety checklist was submitted while scheduled: still this stage, so it counts.
      expect((await go(crewTech, splice, 'start_work')).json().stage.key).toBe('in_progress');
    });

    it('rejects dependency cycles and only lets planners edit dependencies', async () => {
      const { fiber_splicing: splice, acceptance_test: test, underground_bore: bore } = child;
      const cycle = await dispatcher.req('PUT', `/jobs/${splice!.id}/dependencies/${test!.id}`);
      expect(cycle.statusCode).toBe(422);
      expect(cycle.json().code).toBe('dependency_cycle');
      expect((await crewTech.req('PUT', `/jobs/${test!.id}/dependencies/${bore!.id}`)).statusCode).toBe(403);
      expect((await dispatcher.req('PUT', `/jobs/${test!.id}/dependencies/${bore!.id}`, { note: 'conduit proof' })).statusCode).toBe(201);
      expect((await dispatcher.req('PUT', `/jobs/${test!.id}/dependencies/${bore!.id}`)).statusCode).toBe(200);
      expect((await dispatcher.req('DELETE', `/jobs/${test!.id}/dependencies/${bore!.id}`)).statusCode).toBe(204);
      expect((await dispatcher.req('DELETE', `/jobs/${test!.id}/dependencies/${bore!.id}`)).statusCode).toBe(404);
    });

    it('the project closes out when no child work is left open', async () => {
      const blocked = failures(await go(dispatcher, projectId, 'start_closeout'))!;
      expect(blocked[0]).toMatch(/^2 child job\(s\) still open/);

      // Scope change: testing is moved to a later phase; splicing is cancelled for redesign.
      await go(dispatcher, child.acceptance_test!.id, 'cancel');
      await go(dispatcher, child.fiber_splicing!.id, 'cancel');
      const rollup = (await dispatcher.req('GET', `/jobs/${projectId}/rollup`)).json();
      expect(rollup.children).toMatchObject({ total: 4, done: 2, cancelled: 2, percentComplete: 100 });
      expect(rollup.usage).toEqual(expect.arrayContaining([
        { code: 'UNIT-BORE-FT', kind: 'unit', unit: 'ft', status: 'approved', quantity: 640, entries: 1 },
        { code: 'UNIT-STRAND-FT', kind: 'unit', unit: 'ft', status: 'approved', quantity: 3100, entries: 1 },
      ]));
      expect((await go(dispatcher, projectId, 'start_closeout')).json().stage.key).toBe('closeout');
    });
  });

  describe('workflow and sync support', () => {
    it('checks createChildJobs references when validating a workflow', async () => {
      const res = (await admin.req('POST', '/workflows/validate', {
        definition: {
          initialStage: 'a',
          stages: [{ key: 'a', name: 'A', category: 'open' }, { key: 'b', name: 'B', category: 'done' }],
          transitions: [{
            key: 'go', name: 'Go', from: ['a'], to: 'b',
            actions: [{ type: 'createChildJobs', jobs: [
              { key: 'one', jobType: 'not_a_type', title: 'One', dependsOn: ['two'] },
              { key: 'two', jobType: 'underground_bore', title: 'Two' },
            ] }],
          }],
        },
      })).json();
      expect(res.problems.map((p: { message: string }) => p.message)).toEqual([
        "'two' must be an earlier child in this list", "unknown job type 'not_a_type'",
      ]);
    });

    it('field devices record usage offline through sync, once per command', async () => {
      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_splicing', title: 'Splice FDH-12', location: point() })).json();
      await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: utilityCrew, ...slot(1, 4) });
      const pulled = (await crewTech.req('GET', '/sync?cursor=0')).json();
      expect(pulled.usageCodes.map((c: { code: string }) => c.code)).toContain('UNIT-SPLICE');
      const commands = [{ id: randomUUID(), type: 'recordUsage', jobId: job.id, payload: { code: 'UNIT-SPLICE', quantity: 48, workDate: today } }];
      const first = (await crewTech.req('POST', '/sync/commands', { commands })).json().results;
      const retry = (await crewTech.req('POST', '/sync/commands', { commands })).json().results;
      expect(first[0].status).toBe('applied');
      expect(retry[0].duplicate).toBe(true);
      const usage = (await crewTech.req('GET', `/jobs/${job.id}/usage`)).json().items;
      expect(usage).toEqual([expect.objectContaining({ code: 'UNIT-SPLICE', quantity: 48, clientEntryId: commands[0]!.id, orgId: utility })]);
      const bundle = (await crewTech.req('GET', `/sync?cursor=${pulled.cursor}`)).json().jobs.find((b: { job: { id: string } }) => b.job.id === job.id);
      expect(bundle.usage).toHaveLength(1);
    });

    it('a rejected entry can be fixed offline, but not once someone else has changed it', async () => {
      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_splicing', title: 'Splice FDH-14', location: point() })).json();
      await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: utilityCrew, ...slot(1, 4) });
      const record = async (quantity: number) => (await crewTech.req('POST', `/jobs/${job.id}/usage`, { code: 'UNIT-SPLICE', quantity, workDate: today, clientEntryId: randomUUID() })).json();
      const entry = await record(96);
      const rejected = (await admin.req('POST', `/usage/${entry.id}/review`, { decision: 'reject', note: 'Splice report shows 48' })).json();

      const fix = { id: randomUUID(), type: 'updateUsage', usageId: entry.id, baseVersion: rejected.version, payload: { quantity: 48, notes: 'Recounted' } };
      const [applied] = (await crewTech.req('POST', '/sync/commands', { commands: [fix] })).json().results;
      expect(applied).toMatchObject({ status: 'applied', job: { id: job.id } });
      const fixed = (await crewTech.req('GET', `/jobs/${job.id}/usage`)).json().items.find((u: { id: string }) => u.id === entry.id);
      expect(fixed).toMatchObject({ quantity: 48, notes: 'Recounted', status: 'submitted' }); // correcting a rejected entry resubmits it

      // A second entry is rejected, then the reviewer edits it before the phone's offline fix arrives: the fix is refused.
      const other = await record(10);
      const otherRejected = (await admin.req('POST', `/usage/${other.id}/review`, { decision: 'reject', note: 'Check count' })).json();
      await admin.req('PATCH', `/usage/${other.id}`, { quantity: 12 }, { 'if-match': `"${otherRejected.version}"` });
      const stale = { id: randomUUID(), type: 'updateUsage', usageId: other.id, baseVersion: otherRejected.version, payload: { quantity: 11 } };
      const [refused] = (await crewTech.req('POST', '/sync/commands', { commands: [stale] })).json().results;
      expect(refused).toMatchObject({ status: 'rejected', error: { status: 412 } });
    });
  });

  describe('moving in-flight jobs to a new workflow version', () => {
    it('dry-runs, refuses unmapped stages, then migrates with a stage map', async () => {
      const make = async () => (await dispatcher.req('POST', '/jobs', { jobType: 'underground_bore', title: 'Bore for migration', location: point() })).json();
      const planned = await make();
      const scheduled = await make();
      await dispatcher.req('POST', `/jobs/${scheduled.id}/assignments`, { crewId: utilityCrew, ...slot(3, 2) });
      await go(dispatcher, scheduled.id, 'schedule');
      const before = (await admin.req('GET', '/workflows/construction_work/jobs')).json().items;
      const v1 = before[0].version;

      // v2 renames "scheduled" to "crew_booked" and adds a locate step.
      const current = (await admin.req('GET', `/workflows/construction_work/versions/${v1}`)).json().definition;
      const next = JSON.parse(JSON.stringify(current).replaceAll('"scheduled"', '"crew_booked"'));
      next.stages.splice(1, 0, { key: 'locate', name: 'Locate', category: 'active', department: 'locates' });
      next.transitions.push({ key: 'locate_cleared', name: 'Locate cleared', from: ['locate'], to: 'crew_booked' });
      next.transitions.find((t: { key: string }) => t.key === 'schedule').to = 'locate';
      expect((await admin.req('PUT', '/workflows/construction_work/draft', { name: 'Construction Work', definition: next })).statusCode).toBe(200);
      const published = (await admin.req('POST', '/workflows/construction_work/draft/publish')).json();

      const dry = (await admin.req('POST', '/workflows/construction_work/migrations', { fromVersion: v1, jobIds: [planned.id, scheduled.id], dryRun: true })).json();
      expect(dry).toMatchObject({ applied: false, summary: { jobs: 2, movable: 1, failed: 1 } });
      expect(dry.items.find((i: { jobId: string }) => i.jobId === scheduled.id).error).toBe(`stage 'scheduled' does not exist in v${published.version}; add it to stageMap`);
      const refused = (await admin.req('POST', '/workflows/construction_work/migrations', { fromVersion: v1, jobIds: [planned.id, scheduled.id] })).json();
      expect(refused.applied).toBe(false); // nothing moves while any job is unmapped
      expect((await admin.req('POST', '/workflows/construction_work/migrations', { fromVersion: v1, stageMap: { scheduled: 'complete' } })).json().code).toBe('invalid_stage_map');

      const done = (await admin.req('POST', '/workflows/construction_work/migrations', {
        fromVersion: v1, jobIds: [planned.id, scheduled.id], stageMap: { scheduled: 'crew_booked' },
      })).json();
      expect(done).toMatchObject({ applied: true, summary: { movable: 2, failed: 0 } });
      const moved = (await dispatcher.req('GET', `/jobs/${scheduled.id}`)).json();
      expect(moved).toMatchObject({ stage: { key: 'crew_booked' }, workflow: { version: published.version } });
      expect(await eventTypes(env.db, scheduled.id)).toEqual(expect.arrayContaining(['job.workflow_migrated', 'job.stage_changed']));
      expect((await dispatcher.req('GET', `/jobs/${planned.id}`)).json().workflow.version).toBe(published.version);
      // New rules now apply to the migrated job.
      expect((await go(crewTech, scheduled.id, 'start_work')).json().details.failures[0].message).toMatch(/form 'site_safety'/);
    });
  });
});
