/**
 * Every published workflow, every transition, every button.
 *
 * The pages draw one button per entry of `GET /jobs/:id?include=transitions` (enabled when `allowed`, or when it
 * only waits for fields the page asks for; otherwise blocked with the `failures` messages) and a click is
 * `POST /jobs/:id/transitions`. This suite walks that for each (stage, transition) pair read from the published
 * definitions at test time: nothing here names a seeded stage or transition. Guards are satisfied and violated by
 * the generic helpers in workflow-harness.ts.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { caller, orgId, point, setupTestEnv, slot, makeCrew } from './helpers.js';
import { isTerminal, transitionsFrom } from '../src/workflow/definition.js';
import {
  ACTION_TYPES, CHECKED_ACTIONS, GUARD_IMPLS, GUARD_TYPES, advanceTo, checkActions, clickable, createJob, getJob, historyOf, jobTypeSchema,
  loadPublishedWorkflows, makeHarness, ok, patchJob, plantActionProbes, satisfyAll, snapshot, today, transitionEntry,
  transitionPairs, valueFor, type PublishedWorkflow, type Snapshot,
} from './workflow-harness.js';

const env = await setupTestEnv();
const h = await makeHarness(env);
afterAll(() => env.close());

// A tiny workflow of our own so the guard types the seeded workflows do not use (assignedOrg) are still driven.
await ok(await h.admin.req('PUT', '/workflows/zz_guard_zoo/draft', {
  name: 'Guard Zoo (synthetic)',
  definition: {
    initialStage: 'start',
    stages: [
      { key: 'start', name: 'Start', category: 'open', department: 'scheduling' },
      { key: 'claimed', name: 'Claimed', category: 'active', department: 'field_ops' },
      { key: 'done', name: 'Done', category: 'done' },
      { key: 'cancelled', name: 'Cancelled', category: 'cancelled' },
    ],
    transitions: [
      { key: 'claim', name: 'Claim for an org', from: ['start'], to: 'claimed', roles: ['dispatcher', 'department_lead'], guards: [{ type: 'assignedOrg' }, { type: 'requiredInput', fields: ['note'] }] },
      { key: 'finish', name: 'Finish', from: ['claimed'], to: 'done', guards: [{ type: 'hasLocation' }] },
      { key: 'cancel', name: 'Cancel', from: ['*'], to: 'cancelled', guards: [{ type: 'requiredInput', fields: ['cancel_reason'] }] },
    ],
  },
}));
await ok(await h.admin.req('POST', '/workflows/zz_guard_zoo/draft/publish'));
await ok(await h.admin.req('POST', '/job-types', {
  key: 'zz_guard_zoo', name: 'Guard Zoo', workflowKey: 'zz_guard_zoo',
  customFieldSchema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string' }, cancel_reason: { type: 'string' } } },
}), 201);

const workflows: PublishedWorkflow[] = await loadPublishedWorkflows(h.admin);
const exercised = new Set<string>();
const guardsWalked = new Set<string>();
const coverageKey = (wf: { key: string; version: number }, from: string, transition: string) => `${wf.key}@v${wf.version}: ${from} → ${transition}`;
const ROLE_DENIED_CANDIDATES = ['read_only', 'service', 'dispatcher', 'technician', 'department_lead'];
const ACTOR_CANDIDATES = ['dispatcher', 'department_lead', 'technician', 'service'];

// ---------------------------------------------------------------------------
// One block per workflow
// ---------------------------------------------------------------------------

for (const wf of workflows) {
  describe(wf.name, () => {
    const jobType = wf.jobTypes[0];

    it('has a job type that uses it', () => {
      expect(jobType, `no active job type uses workflow '${wf.key}'`).toBeTruthy();
    });
    if (!jobType) return;

    if (wf.definition.onCreate?.length) {
      it(`creating a ${jobType.name} job runs its onCreate actions`, async () => {
        const empty: Snapshot = { tasks: [], openHolds: [], children: [], events: [], seq: 0 };
        const job = await createJob(h, jobType.key);
        expect(job.stage.key).toBe(wf.definition.initialStage);
        const after = await snapshot(h, job.id);
        await checkActions(h, wf.definition.onCreate!, job.id, empty, after, wf.definition.initialStage, expect);
      }, 60_000);
    }

    for (const { from, t } of transitionPairs(wf.definition)) {
      describe(`${t.name} (${from} → ${t.to})`, () => {
        const guards = t.guards ?? [];
        const s: { id?: string; input?: Record<string, unknown>; before?: Snapshot; after?: Snapshot; actorRole?: string; versionBefore?: number } = {};
        const stageDef = wf.definition.stages.find((x) => x.key === t.to)!;

        it('a job gets to the starting stage', async () => {
          const job = await createJob(h, jobType.key);
          s.id = job.id;
          await advanceTo(h, job.id, from);
          const now = await getJob(h, job.id);
          expect(now.stage.key).toBe(from);
          const listed = (now.transitions as { key: string }[]).map((x) => x.key).sort();
          expect(listed, 'the buttons for this stage').toEqual(transitionsFrom(wf.definition, from).map((x) => x.key).sort());
        }, 180_000);

        if (guards.length) {
          it('is blocked, with a readable reason for each unmet rule', async () => {
            const violated: typeof guards = [];
            for (const g of guards) if (await GUARD_IMPLS[g.type]!.violate(g, s.id!, h)) violated.push(g);
            expect(violated.length, 'at least one rule can be made unmet').toBeGreaterThan(0);

            const entry = await transitionEntry(h, s.id!, t.key);
            expect(entry.allowed, 'button is blocked').toBe(false);
            const failed = entry.failures.map((f: { guard: string }) => f.guard);
            for (const g of violated) expect(failed, `failure for ${g.type}`).toContain(g.type);
            for (const f of entry.failures as { guard: string; message: string }[]) {
              expect(guards.map((g) => g.type), `unexpected failure ${f.guard}`).toContain(f.guard);
              expect(typeof f.message).toBe('string');
              expect(f.message.trim().length, `message for ${f.guard}`).toBeGreaterThan(3);
              expect(f.message).not.toMatch(/\[object|undefined|null$/);
            }

            const before = await getJob(h, s.id!, '');
            const res = await h.admin.req('POST', `/jobs/${s.id}/transitions`, { transition: t.key }, { 'if-match': `"${before.version}"` });
            expect([409, 422], `POST status (body: ${res.body.slice(0, 200)})`).toContain(res.statusCode);
            expect(res.json().code).toBe('guard_failed');
            expect(res.json().details.failures.length).toBeGreaterThan(0);
            const after = await getJob(h, s.id!, '');
            expect(after.stage.key).toBe(before.stage.key);
            expect(after.version).toBe(before.version);
            expect(after.customData).toEqual(before.customData);
          }, 120_000);
        }

        it('is enabled once every rule is met, and the roles behave', async () => {
          s.input = await satisfyAll(h, s.id!, t);
          const entry = await transitionEntry(h, s.id!, t.key);
          expect(clickable(entry), `button is usable: ${JSON.stringify(entry.failures)}`).toBe(true);
          if (!guards.some((g) => g.type === 'requiredInput')) expect(entry.allowed).toBe(true);
          const job = await getJob(h, s.id!, '');

          if (t.roles) {
            const denied = ROLE_DENIED_CANDIDATES.find((r) => !t.roles!.includes(r as never));
            if (denied) {
              const view = await transitionEntry(h, s.id!, t.key, h.roles[denied]);
              expect(view.allowed, `${denied} sees it blocked`).toBe(false);
              const roleFailure = view.failures.find((f: { guard: string }) => f.guard === 'role');
              expect(roleFailure?.message, `${denied} is told why`).toBeTruthy();
              const res = await h.roles[denied]!.req('POST', `/jobs/${s.id}/transitions`, { transition: t.key, input: s.input }, { 'if-match': `"${job.version}"` });
              expect(res.statusCode, `${denied} POST`).toBe(403);
              expect(res.json().code).toBe('transition_forbidden');
              const after = await getJob(h, s.id!, '');
              expect(after.stage.key).toBe(from);
              expect(after.version).toBe(job.version);
            }
            for (const role of t.roles) {
              if (role === 'admin' || (role === 'contractor' && job.assignedOrgId !== h.utilityOrgId)) continue;
              const view = await transitionEntry(h, s.id!, t.key, h.roles[role]);
              expect(clickable(view), `${role} may use it: ${JSON.stringify(view.failures)}`).toBe(true);
            }
          } else {
            const view = await transitionEntry(h, s.id!, t.key, h.roles.dispatcher);
            expect(clickable(view), 'open to every role').toBe(true);
          }
        }, 120_000);

        it(`moves the job to ${t.to}`, async () => {
          const actorRole = t.roles?.find((r) => ACTOR_CANDIDATES.includes(r)) ?? (t.roles ? undefined : 'dispatcher');
          const actor = actorRole ? h.roles[actorRole]! : h.admin;
          s.actorRole = actorRole ?? 'admin';
          await plantActionProbes(h, s.id!, t);
          s.before = await snapshot(h, s.id!);
          const job = await getJob(h, s.id!, '');
          s.versionBefore = job.version;
          try {
            const res = await actor.req('POST', `/jobs/${s.id}/transitions`, { transition: t.key, input: Object.keys(s.input!).length ? s.input : undefined, comment: 'workflow suite' }, { 'if-match': `"${job.version}"` });
            expect(res.statusCode, `POST as ${s.actorRole}: ${res.body.slice(0, 300)}`).toBe(200);
            const moved = res.json();
            expect(moved.stage.key).toBe(t.to);
            expect(moved.stage.category).toBe(stageDef.category);
            expect(moved.stage.department ?? null).toBe(stageDef.department ?? null);
            expect(moved.version).toBeGreaterThan(job.version);
            expect(moved.closedAt !== null, 'closedAt is set exactly for finished jobs').toBe(isTerminal(stageDef.category));
            expect(res.headers.etag).toBe(`"${moved.version}"`);
            // A second click on a stale page is refused, not applied twice.
            const stale = await actor.req('POST', `/jobs/${s.id}/transitions`, { transition: t.key, input: s.input }, { 'if-match': `"${job.version}"` });
            expect(stale.statusCode).toBe(412);
            s.after = await snapshot(h, s.id!);
          } finally {
            exercised.add(coverageKey(wf, from, t.key));
            for (const g of guards) guardsWalked.add(g.type);
          }
        }, 120_000);

        if (t.actions?.length) {
          it(`runs its actions (${[...new Set(t.actions.map((a) => a.type))].join(', ')})`, async () => {
            await checkActions(h, t.actions!, s.id!, s.before!, s.after!, t.to, expect);
          }, 60_000);
        }

        it('records the stage change in the job history, and lists the next buttons', async () => {
          const events = (await historyOf(h, s.id!)).filter((e) => e.sequence > s.before!.seq);
          const change = events.find((e) => e.type === 'job.stage_changed');
          expect(change, 'job.stage_changed event').toBeTruthy();
          expect(change!.data).toMatchObject({ transition: t.key, from, to: t.to });
          expect(change!.data.actor, 'who did it').toBeTruthy();
          expect(change!.data.comment).toBe('workflow suite');
          if (stageDef.category === 'done') expect(events.map((e) => e.type)).toContain('job.completed');
          if (stageDef.category === 'cancelled') expect(events.map((e) => e.type)).toContain('job.cancelled');

          const now = await getJob(h, s.id!);
          expect((now.transitions as { key: string }[]).map((x) => x.key).sort()).toEqual(transitionsFrom(wf.definition, t.to).map((x) => x.key).sort());
          const list = (await ok(await h.admin.req('GET', `/jobs/${s.id}/stage-history`))).items as { stage: string }[];
          expect(list.map((x) => x.stage)).toContain(t.to);
        }, 60_000);
      });
    }

    for (const jt of wf.jobTypes) {
      it(`a ${jt.name} job runs from ${wf.definition.initialStage} to done`, async () => {
        const job = await createJob(h, jt.key);
        const done = wf.definition.stages.find((x) => x.category === 'done')!;
        const final = await advanceTo(h, job.id, done.key);
        expect(final.stage.category).toBe('done');
        expect(final.closedAt).toBeTruthy();
        // A finished job offers no buttons.
        expect((await getJob(h, job.id)).transitions).toEqual([]);
      }, 240_000);
    }
  });
}

// ---------------------------------------------------------------------------
// The other buttons on the board and in the field app
// ---------------------------------------------------------------------------

describe('Board and field app: the other buttons', () => {
  const anyType = workflows.find((w) => w.jobTypes.length && w.key !== 'zz_guard_zoo')!.jobTypes[0]!.key;
  const book = async (jobId: string, crewId = h.crewId, hours = 30, extra: object = {}) => {
    // The board's booking dialog body.
    const res = await h.admin.req('POST', `/jobs/${jobId}/assignments`, { crewId, ...slot(hours, 3), estimatedMinutes: 180, notes: null, ...extra }, { 'idempotency-key': randomUUID() });
    return res;
  };

  it('booking status: scheduled → en route → on site → completed (the field app buttons)', async () => {
    const job = await createJob(h, anyType);
    const booked = await ok(await book(job.id), 201);
    let a = booked.assignment;
    expect(a.status).toBe('scheduled');
    for (const status of ['en_route', 'on_site', 'completed']) {
      const res = await h.crewTech.req('PATCH', `/assignments/${a.id}`, { status }, { 'if-match': `"${a.version}"` });
      expect(res.statusCode, res.body).toBe(200);
      a = res.json().assignment;
      expect(a.status).toBe(status);
    }
    const again = await h.crewTech.req('PATCH', `/assignments/${a.id}`, { status: 'en_route' }, { 'if-match': `"${a.version}"` });
    expect(again.statusCode).toBe(409); // a finished booking stays finished
    const events = (await historyOf(h, job.id)).map((e) => e.type);
    expect(events).toContain('assignment.updated');
  });

  it('booking status: an invalid step, a stale click, an outsider and re-planning are all refused', async () => {
    const job = await createJob(h, anyType);
    let a = (await ok(await book(job.id), 201)).assignment;
    a = (await ok(await h.crewTech.req('PATCH', `/assignments/${a.id}`, { status: 'en_route' }, { 'if-match': `"${a.version}"` }))).assignment;
    // en route → completed is not a step the flow allows (on site comes first)
    const skip = await h.crewTech.req('PATCH', `/assignments/${a.id}`, { status: 'completed' }, { 'if-match': `"${a.version}"` });
    expect(skip.statusCode).toBe(409);
    expect(skip.json().code).toBe('invalid_status_change');
    expect((await h.crewTech.req('PATCH', `/assignments/${a.id}`, { status: 'en_route' }, { 'if-match': `"${a.version + 5}"` })).statusCode).toBe(412);
    expect((await h.roles.technician!.req('PATCH', `/assignments/${a.id}`, { status: 'en_route' }, { 'if-match': `"${a.version}"` })).statusCode).toBe(403);
    expect((await h.crewTech.req('PATCH', `/assignments/${a.id}`, { ...slot(50) }, { 'if-match': `"${a.version}"` })).statusCode).toBe(403);
    expect((await h.crewTech.req('PATCH', `/assignments/${a.id}`, { status: 'en_route' })).statusCode).toBe(428);
  });

  // APP BUG: Nullable(Type.String()) body fields are coerced by Ajv, so `null` becomes '' and the FK check fails.
  it('PATCH /jobs/:id with assignedOrgId: null clears the org', async () => {
    const job = await createJob(h, anyType);
    await patchJob(h, job.id, { assignedOrgId: h.utilityOrgId });
    const res = await h.admin.req('PATCH', `/jobs/${job.id}`, { assignedOrgId: null }, { 'if-match': `"${(await getJob(h, job.id, '')).version + 0}"` });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('hold: add and clear from the board, and the field app keeps to its own holds', async () => {
    const job = await createJob(h, anyType);
    await ok(await book(job.id), 201);
    const hold = await ok(await h.admin.req('POST', `/jobs/${job.id}/holds`, { type: 'customer_unavailable', reason: 'nobody home' }), 201);
    expect(hold).toMatchObject({ type: 'customer_unavailable', reason: 'nobody home', open: true });
    expect(await getJob(h, job.id, 'holds')).toMatchObject({ onHold: true, openHoldTypes: ['customer_unavailable'] });
    const cleared = await ok(await h.admin.req('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [hold.id] }));
    expect(cleared.cleared.map((c: { id: string }) => c.id)).toEqual([hold.id]);
    expect(await getJob(h, job.id, 'holds')).toMatchObject({ onHold: false, openHoldTypes: [] });
    expect((await h.admin.req('POST', `/jobs/${job.id}/holds/clear`, {})).statusCode).toBe(400);

    // "Can't finish" in the field app: the crew puts its own hold and lifts it, but not the office's.
    const mine = await ok(await h.crewTech.req('POST', `/jobs/${job.id}/holds`, { type: 'no_access', reason: 'gate locked' }), 201);
    const office = await ok(await h.admin.req('POST', `/jobs/${job.id}/holds`, { type: 'locate_pending', reason: 'waiting for 811' }), 201);
    expect((await h.crewTech.req('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [office.id] })).statusCode).toBe(403);
    expect((await h.crewTech.req('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [mine.id] })).statusCode).toBe(200);
    expect((await h.admin.req('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [office.id] })).statusCode).toBe(200);
  });

  it('task buttons: Start → Mark done → Reopen, with a stale click refused', async () => {
    const job = await createJob(h, anyType);
    let task = await ok(await h.admin.req('POST', `/jobs/${job.id}/tasks`, { department: 'field_ops', title: 'Check the pole' }), 201);
    const press = async (status: string, version = task.version) => h.admin.req('PATCH', `/tasks/${task.id}`, { status }, { 'if-match': `"${version}"` });
    for (const status of ['in_progress', 'done', 'open', 'done']) {
      const res = await press(status);
      expect(res.statusCode, res.body).toBe(200);
      const stale = task.version;
      task = res.json();
      expect(task.status).toBe(status);
      expect(task.version).toBeGreaterThan(stale);
      expect(task.completedAt !== null, 'completedAt follows done').toBe(status === 'done');
    }
    expect((await press('open', 1)).statusCode).toBe(412);
    const listed = (await getJob(h, job.id, 'tasks')).tasks as { status: string }[];
    expect(listed.map((x) => x.status)).toEqual(['done']);
  });

  it('edit details: a merge patch with If-Match saves, clears and rejects bad values', async () => {
    const job = await createJob(h, anyType);
    const schema = await jobTypeSchema(h, anyType);
    const [field, spec] = Object.entries(schema.properties as Record<string, unknown>)[0]!;
    const value = valueFor(spec, field);
    const saved = await h.admin.req('PATCH', `/jobs/${job.id}`, { customData: { [field]: value } }, { 'if-match': `"${job.version}"` });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().customData[field]).toEqual(value);
    expect(saved.json().version).toBe(job.version + 1);
    expect((await h.admin.req('PATCH', `/jobs/${job.id}`, { customData: { [field]: value } }, { 'if-match': `"${job.version}"` })).statusCode).toBe(412);
    expect((await h.admin.req('PATCH', `/jobs/${job.id}`, { customData: { [field]: value } })).statusCode).toBe(428);
    const bad = await h.admin.req('PATCH', `/jobs/${job.id}`, { customData: { [field]: { not: 'valid' } } }, { 'if-match': `"${saved.json().version}"` });
    expect([400, 422]).toContain(bad.statusCode);
    expect((await getJob(h, job.id, '')).customData[field]).toEqual(value);
    const cleared = await h.admin.req('PATCH', `/jobs/${job.id}`, { customData: { [field]: null } }, { 'if-match': `"${saved.json().version}"` });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().customData).not.toHaveProperty(field);
  });

  it('time & materials: add, approve, reject with a note, fix and resubmit', async () => {
    const job = await createJob(h, anyType);
    await ok(await book(job.id), 201);
    const code = h.usageCodes.find((c) => c.active)!;
    const body = (extra: object = {}) => ({ code: code.code, quantity: 2, workDate: today(), crewId: h.crewId, worker: 'A. Tech', notes: null, clientEntryId: randomUUID(), ...extra });
    const first = body();
    const added = await h.crewTech.req('POST', `/jobs/${job.id}/usage`, first);
    expect(added.statusCode, added.body).toBe(201);
    expect(added.json()).toMatchObject({ status: 'submitted', code: code.code, quantity: 2, crewId: h.crewId });
    expect((await h.crewTech.req('POST', `/jobs/${job.id}/usage`, first)).statusCode, 'offline retry').toBe(200);
    const second = (await ok(await h.crewTech.req('POST', `/jobs/${job.id}/usage`, body()), 201));

    const lead = h.roles.department_lead!;
    expect((await h.crewTech.req('POST', `/usage/${added.json().id}/review`, { decision: 'approve' })).statusCode).toBe(403);
    const approved = await lead.req('POST', `/usage/${added.json().id}/review`, { decision: 'approve' });
    expect(approved.json()).toMatchObject({ status: 'approved' });
    expect((await lead.req('POST', `/usage/${second.id}/review`, { decision: 'reject' })).statusCode).toBe(422);
    const rejected = await lead.req('POST', `/usage/${second.id}/review`, { decision: 'reject', note: 'wrong quantity' });
    expect(rejected.json()).toMatchObject({ status: 'rejected', reviewNote: 'wrong quantity' });
    const fixed = await h.crewTech.req('PATCH', `/usage/${second.id}`, { ...body(), clientEntryId: undefined, quantity: 3 }, { 'if-match': `"${rejected.json().version}"` });
    expect(fixed.statusCode, fixed.body).toBe(200);
    expect(fixed.json()).toMatchObject({ status: 'submitted', quantity: 3, reviewNote: null });
    expect((await h.crewTech.req('PATCH', `/usage/${added.json().id}`, { quantity: 9 }, { 'if-match': `"${approved.json().version}"` })).json().code).toBe('usage_locked');
    const bulk = await ok(await lead.req('POST', '/usage/review', { ids: [second.id], decision: 'approve', note: null }));
    expect(bulk.results.map((r: { ok: boolean }) => r.ok)).toEqual([true]);
    expect((await getJob(h, job.id, '')).id).toBe(job.id);
    expect(((await ok(await h.admin.req('GET', '/usage?status=submitted&limit=1000'))).items as { jobId: string }[]).some((u) => u.jobId === job.id)).toBe(false);
  });

  it('new job from the board: the dialog body creates it once per Idempotency-Key and it joins the queue', async () => {
    const key = randomUUID();
    const body = {
      jobType: anyType, title: 'Board-created job', description: 'from the dialog', priority: 'high',
      address: { line1: '12 Oak St', city: 'Austin', state: 'TX' }, location: point(-97.7, 30.3),
    };
    const created = await h.roles.dispatcher!.req('POST', '/jobs', body, { 'idempotency-key': key });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ title: body.title, priority: 'high', address: body.address, location: body.location });
    const replay = await h.roles.dispatcher!.req('POST', '/jobs', body, { 'idempotency-key': key });
    expect(replay.json().id).toBe(created.json().id);
    const queue = (await ok(await h.roles.dispatcher!.req('GET', '/jobs?hasAssignment=false&category=open,active&limit=200'))).items as { id: string }[];
    expect(queue.map((j) => j.id)).toContain(created.json().id);
    expect((await h.roles.dispatcher!.req('POST', '/jobs', { ...body, title: '' })).statusCode).toBe(400);
    expect((await h.roles.dispatcher!.req('POST', '/jobs', { ...body, jobType: 'no_such_type' })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('crew move: another company\'s crew needs reassignOrg, then the job changes hands', async () => {
    const acme = await orgId(env.db, 'wf-acme');
    const acmeForeman = await caller(env, 'contractor', { orgId: acme, name: 'wf-acme-foreman' });
    const acmeCrew = await makeCrew(env, h.admin, 'wf-acme-crew', acme, [acmeForeman.clientId], 'field_ops');
    const job = await createJob(h, anyType);
    const a = (await ok(await book(job.id), 201)).assignment;
    expect((await getJob(h, job.id, '')).assignedOrgId).toBe(h.utilityOrgId);
    expect((await acmeForeman.req('GET', `/jobs/${job.id}`)).statusCode, 'not theirs yet').toBe(404);

    // Drag the booking to the other company's crew and a new day.
    const move = { crewId: acmeCrew, ...slot(60, 3) };
    const refused = await h.admin.req('PATCH', `/assignments/${a.id}`, move, { 'if-match': `"${a.version}"` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('org_mismatch');
    expect((await getJob(h, job.id, '')).assignedOrgId).toBe(h.utilityOrgId);
    const moved = await h.admin.req('PATCH', `/assignments/${a.id}`, { ...move, reassignOrg: true }, { 'if-match': `"${a.version}"` });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json().assignment).toMatchObject({ crewId: acmeCrew });
    expect((await getJob(h, job.id, '')).assignedOrgId).toBe(acme);
    expect((await acmeForeman.req('GET', `/jobs/${job.id}`)).statusCode, 'theirs now').toBe(200);
    expect((await ok(await h.admin.req('GET', `/jobs/${job.id}/history?limit=500`))).events.map((e: { type: string }) => e.type)).toContain('job.assigned');
  });
});

// ---------------------------------------------------------------------------
// Coverage: new transitions, guards and actions cannot slip in untested
// ---------------------------------------------------------------------------

describe('Coverage', () => {
  it('exercised every transition of every published workflow', async () => {
    const now = await loadPublishedWorkflows(h.admin);
    const expected = now.flatMap((wf) => transitionPairs(wf.definition).map((p) => coverageKey(wf, p.from, p.t.key)));
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.filter((k) => !exercised.has(k)), 'transitions with no test (workflow changed while running?)').toEqual([]);
  });

  it('has a satisfy() and violate() for every guard type the workflow schema allows', () => {
    expect(GUARD_TYPES.length).toBeGreaterThan(5);
    expect(Object.keys(GUARD_IMPLS).sort(), 'add the new guard type to GUARD_IMPLS in workflow-harness.ts').toEqual([...GUARD_TYPES].sort());
    for (const type of GUARD_TYPES) {
      expect(typeof GUARD_IMPLS[type]!.satisfy, type).toBe('function');
      expect(typeof GUARD_IMPLS[type]!.violate, type).toBe('function');
    }
  });

  it('walked at least one transition for every guard type', () => {
    expect(GUARD_TYPES.filter((g) => !guardsWalked.has(g))).toEqual([]);
  });

  it('can verify every action type the workflow schema allows', () => {
    expect([...ACTION_TYPES].sort(), 'add a checker for the new action type in checkActions()').toEqual([...CHECKED_ACTIONS].sort());
  });

  it('read each guard type from the published workflows', async () => {
    const used = new Set(workflows.flatMap((wf) => wf.definition.transitions.flatMap((t) => (t.guards ?? []).map((g) => g.type))));
    expect([...used].filter((g) => !GUARD_TYPES.includes(g))).toEqual([]);
  });
});
