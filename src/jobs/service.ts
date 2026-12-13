import { resolveAudience, writeNotifications } from '../comments/alerts.js';
import { isDeepStrictEqual } from 'node:util';
import { runAll, withTx, type Db, type Tx } from '../db/pool.js';
import { actorOf, type Principal } from '../auth/principal.js';
import { emitEvent } from '../events/emit.js';
import { newId } from '../lib/ids.js';
import { mergePatch } from '../lib/merge-patch.js';
import { ApiError, badRequest, conflict, forbidden, notFound, preconditionFailed, unprocessable } from '../lib/errors.js';
import { isTerminal, stageOf, type ActionDef, type WorkflowDefinition } from '../workflow/definition.js';
import { availableTransitions, evaluateTransition, findTransition, type GuardContext } from '../workflow/engine.js';
import { getWorkflowById, latestPublished } from '../workflow/repo.js';
import { getJobType, validateCustomData, type Priority } from './job-types.js';
import { closeStint, openStint, syncPause } from '../sla/clock.js';
import { assertGeometry } from './geojson.js';
import {
  fetchJob,
  findJobIdByExternalRef,
  holdView,
  jobView,
  listHolds,
  listTasks,
  taskView,
  type HoldRow,
  type JobRow,
  type SiteContact,
  type TaskRow,
} from './repo.js';

export interface Ctx {
  db: Db;
  principal: Principal;
  requestId: string;
}

export interface ExternalRefInput {
  system: string;
  externalId: string;
  snapshot?: unknown;
}

export interface CreateJobInput {
  jobType: string;
  title: string;
  description?: string | null;
  priority?: Priority;
  location?: unknown;
  address?: Record<string, unknown> | null;
  parentId?: string | null;
  assignedOrgId?: string | null;
  customData?: Record<string, unknown>;
  externalRefs?: ExternalRefInput[];
  siteContact?: SiteContact | null;
}

export interface UpdateJobInput {
  title?: string;
  description?: string | null;
  priority?: Priority;
  location?: unknown;
  address?: Record<string, unknown> | null;
  parentId?: string | null;
  assignedOrgId?: string | null;
  siteContact?: SiteContact | null;
  /** JSON Merge Patch applied to the existing custom data. */
  customData?: Record<string, unknown>;
}

export interface TransitionInput {
  transition: string;
  /** JSON Merge Patch applied to custom data as part of the transition. */
  input?: Record<string, unknown>;
  comment?: string;
}

/** What people in the field may change on a job: notes and the job's own fields. Everything else is the office's. */
const FIELD_EDITABLE = new Set(['description', 'customData']);
const FIELD_ROLES = new Set(['technician', 'contractor']);

/** Technicians act on jobs booked to their crews; department leads on jobs in their own departments. Contractors are already org-scoped. */
async function assertMayChangeJob(tx: Tx, p: Principal, job: JobRow, what: string) {
  if (p.role === 'technician') {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id WHERE a.job_id = $1 AND m.client_id = $2 AND a.status <> 'cancelled' LIMIT 1`,
      [job.id, p.clientId],
    );
    if (!rowCount) throw forbidden(`only a crew booked on this job can ${what}`);
  }
  if (p.role === 'department_lead' && p.departments.length && job.department && !p.departments.includes(job.department)) {
    throw forbidden(`this job is with department '${job.department}', not yours`);
  }
}

/** Trims the contact; one with nothing in it is stored as no contact. */
function normalizeContact(c: SiteContact | null | undefined): SiteContact | null {
  if (!c) return null;
  const v = (x: string | null | undefined) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  const out = { name: v(c.name), phone: v(c.phone), notes: v(c.notes) };
  return out.name || out.phone || out.notes ? out : null;
}

const ev = (ctx: Ctx, tx: Tx, type: string, jobId: string | null, data: Record<string, unknown>) =>
  emitEvent(tx, { type, jobId, actor: actorOf(ctx.principal), requestId: ctx.requestId, data });

async function lockJob(tx: Tx, id: string, principal: Principal): Promise<JobRow> {
  const { rowCount } = await tx.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
  if (!rowCount) throw notFound('Job');
  return fetchJob(tx, id, principal);
}

function checkVersion(job: { version: number }, expected: number | undefined) {
  if (expected !== undefined && expected !== job.version) {
    throw preconditionFailed(`job is at version ${job.version}, request expected ${expected}`, { currentVersion: job.version });
  }
}

async function bumpVersion(tx: Tx, jobId: string) {
  await tx.query('UPDATE jobs SET version = version + 1, updated_at = now() WHERE id = $1', [jobId]);
}

function slaDue(def: WorkflowDefinition, stageKey: string): Date | null {
  const hours = stageOf(def, stageKey).slaHours;
  return hours ? new Date(Date.now() + hours * 3_600_000) : null;
}

async function assertNoParentCycle(tx: Tx, jobId: string, parentId: string) {
  if (parentId === jobId) throw unprocessable('invalid_parent', 'a job cannot be its own parent');
  const { rowCount } = await tx.query(
    `WITH RECURSIVE ancestors AS (
       SELECT id, parent_id FROM jobs WHERE id = $1
       UNION SELECT j.id, j.parent_id FROM jobs j JOIN ancestors a ON j.id = a.parent_id)
     SELECT 1 FROM ancestors WHERE id = $2`,
    [parentId, jobId],
  );
  if (rowCount) throw unprocessable('invalid_parent', 'parent assignment would create a cycle');
}

// ---------------------------------------------------------------------------
// Workflow actions
// ---------------------------------------------------------------------------

/** An address object as one line, in postal order (jsonb keeps keys sorted, so plain values read city-first). */
function addressLine(a: unknown): string {
  if (!a || typeof a !== 'object') return '';
  const o = a as Record<string, unknown>;
  const order = ['line1', 'line2', 'street', 'unit', 'city', 'state', 'postcode', 'zip', 'country'];
  const keys = [...order.filter((k) => k in o), ...Object.keys(o).filter((k) => !order.includes(k))];
  return keys.map((k) => o[k]).filter((v) => typeof v === 'string' || typeof v === 'number').map(String).filter((v) => v.trim()).join(', ');
}

/** Resolves a notify action's audience to people and puts the alert in their inbox. */
async function notify(ctx: Ctx, tx: Tx, jobId: string, a: Extract<ActionDef, { type: 'notify' }>) {
  const job = await fetchJob(tx, jobId);
  const fill = (t: string) => t
    .replaceAll('{number}', job.number).replaceAll('{title}', job.title).replaceAll('{stage}', job.stage_name)
    .replaceAll('{address}', addressLine(job.address));
  const message = fill(a.message);
  // One audience rule for workflow alerts and job notes (contractors only hear about their own org's jobs).
  const recipients = await resolveAudience(tx, job, a.to);
  await writeNotifications(tx, recipients, jobId, message, a.urgent === true);
  await ev(ctx, tx, 'job.notified', jobId, { message, urgent: a.urgent === true, audience: a.to, recipients: recipients.length, target: a.target ?? null, job: jobView(job) });
}

async function runActions(ctx: Ctx, tx: Tx, job: { id: string; stage: string }, actions: ActionDef[] | undefined) {
  for (const a of actions ?? []) {
    switch (a.type) {
      case 'createChildJobs': {
        await spawnChildren(ctx, tx, job.id, a.jobs);
        break;
      }
      case 'createTask': {
        const due = a.dueInHours ? new Date(Date.now() + a.dueInHours * 3_600_000) : null;
        const { rows } = await tx.query<TaskRow>(
          `INSERT INTO tasks (id, job_id, department, title, description, status, due_at, stage, created_by)
           VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8) RETURNING *`,
          [newId('tsk'), job.id, a.department, a.title, a.description ?? null, due, job.stage, `workflow:${ctx.principal.clientId}`],
        );
        await ev(ctx, tx, 'task.created', job.id, { task: taskView(rows[0]!) });
        break;
      }
      case 'addHold': {
        const expected = a.expectedClearInHours ? new Date(Date.now() + a.expectedClearInHours * 3_600_000) : null;
        const { rows } = await tx.query<HoldRow>(
          `INSERT INTO holds (id, job_id, type, reason, owner_department, expected_clear_at, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [newId('hld'), job.id, a.holdType, a.reason ?? null, a.ownerDepartment ?? null, expected, `workflow:${ctx.principal.clientId}`],
        );
        await ev(ctx, tx, 'hold.added', job.id, { hold: holdView(rows[0]!) });
        break;
      }
      case 'clearHolds': {
        const { rows } = await tx.query<HoldRow>(
          `UPDATE holds SET cleared_at = now(), cleared_by = $3, clear_note = $4
           WHERE job_id = $1 AND cleared_at IS NULL AND ($2::text[] IS NULL OR type = ANY($2)) RETURNING *`,
          [job.id, a.holdTypes ?? null, ctx.principal.clientId, a.note ?? 'cleared by workflow'],
        );
        for (const h of rows) await ev(ctx, tx, 'hold.cleared', job.id, { hold: holdView(h) });
        break;
      }
      case 'send': {
        const current = await fetchJob(tx, job.id);
        await ev(ctx, tx, 'job.sent', job.id, { target: a.target, note: a.note ?? null, job: jobView(current) });
        break;
      }
      case 'notify': {
        await notify(ctx, tx, job.id, a);
        break;
      }
      case 'cancelOpenTasks': {
        const { rows } = await tx.query<TaskRow>(
          `UPDATE tasks SET status = 'cancelled', version = version + 1, updated_at = now()
           WHERE job_id = $1 AND status IN ('open', 'in_progress') RETURNING *`,
          [job.id],
        );
        for (const t of rows) await ev(ctx, tx, 'task.updated', job.id, { task: taskView(t), changes: { status: { to: 'cancelled' } } });
        break;
      }
    }
  }
}

/**
 * Creates the children named by a createChildJobs action. Children inherit the
 * parent's location, address, priority and org; a child that already exists
 * for this parent (same key) is reused, so the action is safe to re-run.
 */
async function spawnChildren(ctx: Ctx, tx: Tx, parentId: string, specs: Extract<ActionDef, { type: 'createChildJobs' }>['jobs']) {
  const parent = await fetchJob(tx, parentId);
  const idsByKey = new Map<string, string>();
  for (const spec of specs) {
    const { rows } = await tx.query<{ id: string }>('SELECT id FROM jobs WHERE parent_id = $1 AND spawn_key = $2', [parentId, spec.key]);
    let childId = rows[0]?.id;
    if (!childId) {
      const child = await createJobTx(ctx, tx, {
        jobType: spec.jobType,
        title: `${spec.title} – ${parent.title}`,
        priority: spec.priority ?? parent.priority,
        location: parent.location_json ?? undefined,
        address: parent.address,
        parentId,
        assignedOrgId: parent.assigned_org_id,
      }, { spawnKey: spec.key, skipOrgCheck: true });
      childId = child.id;
    }
    idsByKey.set(spec.key, childId);
    for (const dep of spec.dependsOn ?? []) {
      const depId = idsByKey.get(dep)!;
      const { rowCount } = await tx.query(
        `INSERT INTO job_dependencies (job_id, depends_on_id, created_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [childId, depId, `workflow:${ctx.principal.clientId}`],
      );
      if (rowCount) await ev(ctx, tx, 'job.dependency_added', childId, { jobId: childId, dependsOnId: depId });
    }
  }
}

/** After a job finishes, tells every job that was waiting only on it (and other finished jobs) that it can proceed. */
async function announceUnblocked(ctx: Ctx, tx: Tx, finishedJobId: string) {
  const { rows } = await tx.query<{ job_id: string }>(
    `SELECT d.job_id FROM job_dependencies d JOIN jobs j ON j.id = d.job_id
     WHERE d.depends_on_id = $1 AND j.stage_category IN ('open', 'active')
       AND NOT EXISTS (SELECT 1 FROM job_dependencies d2 JOIN jobs b ON b.id = d2.depends_on_id
                       WHERE d2.job_id = d.job_id AND b.stage_category <> 'done')`,
    [finishedJobId],
  );
  for (const r of rows) {
    const job = await fetchJob(tx, r.job_id);
    await ev(ctx, tx, 'job.dependencies_met', r.job_id, { job: jobView(job), completedJobId: finishedJobId });
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function insertExternalRef(tx: Tx, jobId: string, r: ExternalRefInput) {
  const existing = await findJobIdByExternalRef(tx, r.system, r.externalId);
  if (existing && existing !== jobId) {
    throw conflict('external_ref_taken', `${r.system}:${r.externalId} is already linked to another job`, { jobId: existing });
  }
  // The WHERE makes a concurrent claim by another job (committed after our check) surface as a conflict.
  const { rowCount } = await tx.query(
    `INSERT INTO job_external_refs (job_id, system, external_id, snapshot) VALUES ($1, $2, $3, $4)
     ON CONFLICT (system, external_id) DO UPDATE SET snapshot = COALESCE(EXCLUDED.snapshot, job_external_refs.snapshot), synced_at = now()
     WHERE job_external_refs.job_id = EXCLUDED.job_id`,
    [jobId, r.system, r.externalId, r.snapshot === undefined ? null : JSON.stringify(r.snapshot)],
  );
  if (!rowCount) throw conflict('external_ref_taken', `${r.system}:${r.externalId} is already linked to another job`);
}

async function createJobTx(ctx: Ctx, tx: Tx, input: CreateJobInput, opts: { spawnKey?: string; skipOrgCheck?: boolean } = {}): Promise<JobRow> {
  const p = ctx.principal;
  let assignedOrgId = input.assignedOrgId ?? null;
  if (p.role === 'contractor' && !opts.skipOrgCheck) {
    if (assignedOrgId && assignedOrgId !== p.orgId) throw forbidden('contractors can only create jobs for their own org');
    assignedOrgId = p.orgId;
  }
  const jt = await getJobType(tx, input.jobType);
  if (!jt.active) throw unprocessable('job_type_inactive', `job type '${jt.key}' is not active`);
  const wf = await latestPublished(tx, jt.workflow_key);
  if (!wf) throw unprocessable('workflow_not_published', `workflow '${jt.workflow_key}' has no published version`);
  const customData = input.customData ?? {};
  validateCustomData(jt, customData);
  if (input.location != null) assertGeometry(input.location);
  if (input.parentId) await fetchJob(tx, input.parentId, opts.spawnKey ? undefined : p);

  const def = wf.definition;
  const initial = stageOf(def, def.initialStage);
  const id = newId('job');
  const { rows: seq } = await tx.query<{ n: number }>("SELECT nextval('job_number_seq') AS n");
  const number = `JOB-${new Date().getUTCFullYear()}-${String(seq[0]!.n).padStart(6, '0')}`;
  await tx.query(
    `INSERT INTO jobs (id, number, job_type, workflow_id, stage, stage_category, department, sla_due_at, title, description,
                       priority, location, address, parent_id, assigned_org_id, custom_data, created_by, spawn_key, site_contact)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
             CASE WHEN $12::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($12::text), 4326) END,
             $13, $14, $15, $16, $17, $18, $19)`,
    [
      id, number, jt.key, wf.id, initial.key, initial.category, initial.department ?? null, slaDue(def, initial.key),
      input.title, input.description ?? null, input.priority ?? jt.default_priority,
      input.location == null ? null : JSON.stringify(input.location), input.address ?? null,
      input.parentId ?? null, assignedOrgId, customData, p.clientId, opts.spawnKey ?? null, normalizeContact(input.siteContact),
    ],
  );
  for (const r of input.externalRefs ?? []) await insertExternalRef(tx, id, r);
  await openStint(tx, id, null);
  const created = await fetchJob(tx, id);
  await ev(ctx, tx, 'job.created', id, { job: jobView(created) });
  await runActions(ctx, tx, { id, stage: initial.key }, def.onCreate);
  await syncPause(tx, id);
  return fetchJob(tx, id);
}

export function createJob(ctx: Ctx, input: CreateJobInput): Promise<JobRow> {
  return withTx(ctx.db, (tx) => createJobTx(ctx, tx, input));
}

async function updateJobTx(ctx: Ctx, tx: Tx, id: string, patch: UpdateJobInput, expectedVersion?: number): Promise<JobRow> {
  const p = ctx.principal;
  if (FIELD_ROLES.has(p.role)) {
    const blocked = Object.keys(patch).filter((k) => !FIELD_EDITABLE.has(k));
    if (blocked.length) throw forbidden(`${p.role}s may only change the notes and job details, not: ${blocked.join(', ')}`);
  }
  const job = await lockJob(tx, id, p);
  checkVersion(job, expectedVersion);
  await assertMayChangeJob(tx, p, job, 'edit it');
  if (isTerminal(job.stage_category)) throw conflict('job_closed', `job is ${job.stage_category}; it can no longer be edited`);

  const sets: string[] = [];
  const params: unknown[] = [id];
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const set = (column: string, field: string, from: unknown, to: unknown, sqlValue = (ph: string) => ph, raw: unknown = to) => {
    if (isDeepStrictEqual(from, to)) return;
    params.push(raw);
    sets.push(`${column} = ${sqlValue(`$${params.length}`)}`);
    changes[field] = { from, to };
  };

  if (patch.title !== undefined) set('title', 'title', job.title, patch.title);
  if (patch.description !== undefined) set('description', 'description', job.description, patch.description);
  if (patch.priority !== undefined) set('priority', 'priority', job.priority, patch.priority);
  if (patch.address !== undefined) set('address', 'address', job.address, patch.address);
  if (patch.location !== undefined) {
    if (patch.location !== null) assertGeometry(patch.location);
    set('location', 'location', job.location_json, patch.location,
      (ph) => `CASE WHEN ${ph}::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON(${ph}::text), 4326) END`,
      patch.location === null ? null : JSON.stringify(patch.location));
  }
  if (patch.parentId !== undefined) {
    if (patch.parentId) {
      await fetchJob(tx, patch.parentId, p);
      await assertNoParentCycle(tx, id, patch.parentId);
    }
    set('parent_id', 'parentId', job.parent_id, patch.parentId);
  }
  if (patch.siteContact !== undefined) set('site_contact', 'siteContact', job.site_contact, normalizeContact(patch.siteContact));
  if (patch.assignedOrgId !== undefined) set('assigned_org_id', 'assignedOrgId', job.assigned_org_id, patch.assignedOrgId);
  if (patch.customData !== undefined) {
    const merged = mergePatch(job.custom_data, patch.customData);
    validateCustomData(await getJobType(tx, job.job_type), merged);
    set('custom_data', 'customData', job.custom_data, merged);
  }
  if (!sets.length) return job;

  await tx.query(`UPDATE jobs SET ${sets.join(', ')}, version = version + 1, updated_at = now() WHERE id = $1`, params);
  const updated = await fetchJob(tx, id);
  await ev(ctx, tx, 'job.updated', id, { job: jobView(updated), changes });
  if (changes.assignedOrgId) await ev(ctx, tx, 'job.assigned', id, { job: jobView(updated), assignedOrgId: updated.assigned_org_id, previousOrgId: job.assigned_org_id });
  return updated;
}

export function updateJob(ctx: Ctx, id: string, patch: UpdateJobInput, expectedVersion?: number): Promise<JobRow> {
  return withTx(ctx.db, (tx) => updateJobTx(ctx, tx, id, patch, expectedVersion));
}

/**
 * Creates or updates the job linked to an external record. Lets source systems
 * (BSS orders, NOC alarms...) push state without ever storing JMS ids.
 */
export async function upsertByExternalRef(
  ctx: Ctx,
  ref: { system: string; externalId: string },
  body: CreateJobInput & { snapshot?: unknown },
  expectedVersion?: number,
): Promise<{ created: boolean; job: JobRow }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await withTx(ctx.db, async (tx) => {
        const existingId = await findJobIdByExternalRef(tx, ref.system, ref.externalId);
        if (!existingId) {
          const refs = [...(body.externalRefs ?? []).filter((r) => r.system !== ref.system || r.externalId !== ref.externalId),
            { system: ref.system, externalId: ref.externalId, snapshot: body.snapshot }];
          return { created: true, job: await createJobTx(ctx, tx, { ...body, externalRefs: refs }) };
        }
        const current = await fetchJob(tx, existingId, ctx.principal);
        if (body.jobType !== current.job_type) {
          throw conflict('job_type_mismatch', `linked job is a '${current.job_type}', not '${body.jobType}'`, { jobId: existingId });
        }
        const { jobType: _t, externalRefs, snapshot, ...patch } = body;
        if (snapshot !== undefined || externalRefs?.length) {
          for (const r of [...(externalRefs ?? []), { ...ref, snapshot }]) await insertExternalRef(tx, existingId, r);
        }
        const patchable: UpdateJobInput = { ...patch };
        // Upserts never reset values the caller did not send.
        for (const k of Object.keys(patchable) as (keyof UpdateJobInput)[]) if (patchable[k] === undefined) delete patchable[k];
        const updated = isTerminal(current.stage_category) && Object.keys(patchable).length === 0
          ? current
          : await updateJobTx(ctx, tx, existingId, patchable, expectedVersion);
        return { created: false, job: updated };
      });
    } catch (err) {
      // Two creators raced on the same external ref: the loser's transaction (and its
      // half-created job) rolls back, and it retries as an update of the winner's job.
      if (attempt === 0 && err instanceof ApiError && err.code === 'external_ref_taken') continue;
      throw err;
    }
  }
  throw new Error('unreachable');
}

export async function linkExternalRef(ctx: Ctx, jobId: string, ref: ExternalRefInput): Promise<JobRow> {
  return withTx(ctx.db, async (tx) => {
    await lockJob(tx, jobId, ctx.principal);
    await insertExternalRef(tx, jobId, ref);
    await bumpVersion(tx, jobId);
    const job = await fetchJob(tx, jobId);
    await ev(ctx, tx, 'job.external_ref_linked', jobId, { job: jobView(job), externalRef: { system: ref.system, externalId: ref.externalId } });
    return job;
  });
}

/**
 * Refreshes the cached copy of an external record (a GIS feature, say) on the
 * job it is linked to. Returns null when no job links to it.
 */
export async function refreshExternalSnapshot(ctx: Ctx, system: string, externalId: string, snapshot: unknown): Promise<JobRow | null> {
  return withTx(ctx.db, async (tx) => {
    const jobId = await findJobIdByExternalRef(tx, system, externalId);
    if (!jobId) return null;
    await lockJob(tx, jobId, ctx.principal);
    await tx.query('UPDATE job_external_refs SET snapshot = $3, synced_at = now() WHERE system = $1 AND external_id = $2', [system, externalId, JSON.stringify(snapshot)]);
    await bumpVersion(tx, jobId);
    const job = await fetchJob(tx, jobId);
    await ev(ctx, tx, 'job.external_ref_updated', jobId, { job: jobView(job), externalRef: { system, externalId, snapshot } });
    return job;
  });
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** Gathers every fact the workflow guards can look at, in one place. */
export async function guardContext(q: Tx | Db, job: JobRow, principal: Principal, customData: Record<string, unknown>, input: Record<string, unknown>): Promise<GuardContext> {
  const [holds, tasks, forms, attachments, assignments, deps, children, usage] = await runAll(q, [
    () => listHolds(q, job.id, true),
    () => listTasks(q, job.id),
    () => q.query<{ template_key: string; submitted_at: Date }>('SELECT template_key, submitted_at FROM form_submissions WHERE job_id = $1', [job.id]),
    () => q.query<{ kind: string; tags: string[]; stored_at: Date }>(`SELECT kind, tags, stored_at FROM attachments WHERE job_id = $1 AND status = 'stored'`, [job.id]),
    () => q.query<{ n: number }>(`SELECT count(*)::int AS n FROM assignments WHERE job_id = $1 AND status <> 'cancelled'`, [job.id]),
    () => q.query<{ number: string; category: string }>(
      `SELECT j.number, j.stage_category AS category FROM job_dependencies d JOIN jobs j ON j.id = d.depends_on_id WHERE d.job_id = $1 ORDER BY j.number`, [job.id]),
    () => q.query<{ number: string; job_type: string; category: string }>(
      'SELECT number, job_type, stage_category AS category FROM jobs WHERE parent_id = $1 ORDER BY number', [job.id]),
    () => q.query<{ kind: string; code: string; status: string }>(`SELECT kind, code, status FROM usage_entries WHERE job_id = $1 AND status <> 'deleted'`, [job.id]),
  ] as const);
  return {
    job: {
      stage: job.stage,
      stageEnteredAt: job.stage_entered_at,
      customData,
      hasLocation: job.location_json !== null,
      assignedOrgId: job.assigned_org_id,
      department: job.department,
    },
    openHolds: holds,
    tasks,
    forms: forms.rows.map((f) => ({ templateKey: f.template_key, submittedAt: f.submitted_at })),
    attachments: attachments.rows.map((a) => ({ kind: a.kind, tags: a.tags, storedAt: a.stored_at })),
    activeAssignments: assignments.rows[0]!.n,
    dependencies: deps.rows,
    children: children.rows.map((c) => ({ number: c.number, jobType: c.job_type, category: c.category })),
    usage: usage.rows,
    input,
    principal,
  };
}

/** Transitions out of the current stage, each with the reasons it is blocked (if any). */
export async function describeTransitions(ctx: Ctx, jobId: string) {
  const job = await fetchJob(ctx.db, jobId, ctx.principal);
  const wf = await getWorkflowById(ctx.db, job.workflow_id);
  const gctx = await guardContext(ctx.db, job, ctx.principal, job.custom_data, {});
  return { jobVersion: job.version, stage: job.stage, transitions: availableTransitions(wf.definition, gctx) };
}

export async function transitionJob(ctx: Ctx, jobId: string, req: TransitionInput, expectedVersion?: number): Promise<JobRow> {
  return withTx(ctx.db, async (tx) => {
    const job = await lockJob(tx, jobId, ctx.principal);
    checkVersion(job, expectedVersion);
    const def = (await getWorkflowById(tx, job.workflow_id)).definition;
    const t = findTransition(def, job.stage, req.transition);
    if (!t) {
      const known = def.transitions.some((x) => x.key === req.transition);
      throw conflict(known ? 'transition_not_available' : 'unknown_transition',
        known ? `'${req.transition}' is not available from stage '${job.stage}'` : `workflow has no transition '${req.transition}'`,
        { stage: job.stage });
    }
    const input = req.input ?? {};
    const customData = Object.keys(input).length ? mergePatch(job.custom_data, input) : job.custom_data;
    if (customData !== job.custom_data) validateCustomData(await getJobType(tx, job.job_type), customData);

    const result = evaluateTransition(t, await guardContext(tx, job, ctx.principal, customData, input));
    if (!result.allowed) {
      // Not being allowed to act at all wins over business-rule failures.
      const forbiddenCaller = result.failures.some((f) => ['scope', 'role', 'org', 'department'].includes(f.guard));
      throw new ApiError(forbiddenCaller ? 403 : 409, forbiddenCaller ? 'transition_forbidden' : 'guard_failed',
        `transition '${t.key}' is blocked`, { failures: result.failures });
    }

    const to = stageOf(def, t.to);
    const terminal = isTerminal(to.category);
    await closeStint(tx, jobId, t.key);
    await tx.query(
      `UPDATE jobs SET stage = $2, stage_category = $3, department = $4, stage_entered_at = now(), sla_due_at = $5,
              sla_paused_at = NULL, custom_data = $6, closed_at = $7, version = version + 1, updated_at = now()
       WHERE id = $1`,
      [jobId, to.key, to.category, to.department ?? null, slaDue(def, to.key), customData, terminal ? new Date() : null],
    );
    await openStint(tx, jobId, t.key);
    const moved = await fetchJob(tx, jobId);
    await ev(ctx, tx, 'job.stage_changed', jobId, {
      job: jobView(moved),
      transition: t.key,
      from: job.stage,
      to: to.key,
      comment: req.comment ?? null,
      input,
    });
    await runActions(ctx, tx, { id: jobId, stage: to.key }, t.actions);
    await syncPause(tx, jobId);
    const final = await fetchJob(tx, jobId);
    if (to.category === 'done') {
      await ev(ctx, tx, 'job.completed', jobId, { job: jobView(final) });
      await announceUnblocked(ctx, tx, jobId);
    }
    if (to.category === 'cancelled') await ev(ctx, tx, 'job.cancelled', jobId, { job: jobView(final), comment: req.comment ?? null });
    return final;
  });
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export interface CreateTaskInput {
  department: string;
  title: string;
  description?: string | null;
  assignee?: string | null;
  dueAt?: string | null;
}

/**
 * Field roles and department leads work only their own departments' tasks (when they have departments).
 * A technician also needs a crew of theirs booked on the job, the same rule as for editing the job, unless the
 * task is their department's work and no crew of that department is booked on the job: work handed out by
 * department rather than by booking (an 811 locate, say) stays with that department's people.
 */
async function assertTaskAccess(tx: Tx, p: Principal, job: JobRow, department: string, what: string) {
  if (['technician', 'contractor', 'department_lead'].includes(p.role) && p.departments.length && !p.departments.includes(department)) {
    throw forbidden(`task belongs to department '${department}'`);
  }
  if (p.role !== 'technician') return;
  if (p.departments.includes(department)) {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM assignments a JOIN crews c ON c.id = a.crew_id
        WHERE a.job_id = $1 AND a.status <> 'cancelled' AND c.department = $2 LIMIT 1`,
      [job.id, department],
    );
    if (!rowCount) return;
  }
  await assertMayChangeJob(tx, p, job, what);
}

export async function createTask(ctx: Ctx, jobId: string, input: CreateTaskInput): Promise<TaskRow> {
  return withTx(ctx.db, async (tx) => {
    const job = await lockJob(tx, jobId, ctx.principal);
    if (isTerminal(job.stage_category)) throw conflict('job_closed', `job is ${job.stage_category}`);
    await assertTaskAccess(tx, ctx.principal, job, input.department, 'add tasks to it');
    const { rows } = await tx.query<TaskRow>(
      `INSERT INTO tasks (id, job_id, department, title, description, status, assignee, due_at, stage, created_by)
       VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8, $9) RETURNING *`,
      [newId('tsk'), jobId, input.department, input.title, input.description ?? null, input.assignee ?? null, input.dueAt ?? null, job.stage, ctx.principal.clientId],
    );
    await ev(ctx, tx, 'task.created', jobId, { task: taskView(rows[0]!) });
    return rows[0]!;
  });
}

export interface UpdateTaskInput {
  status?: TaskRow['status'];
  title?: string;
  description?: string | null;
  assignee?: string | null;
  dueAt?: string | null;
}

export async function getTask(ctx: Ctx, taskId: string): Promise<TaskRow> {
  const { rows } = await ctx.db.query<TaskRow>('SELECT * FROM tasks WHERE id = $1', [taskId]);
  if (!rows[0]) throw notFound('Task');
  await fetchJob(ctx.db, rows[0].job_id, ctx.principal); // scoping
  return rows[0];
}

export async function updateTask(ctx: Ctx, taskId: string, patch: UpdateTaskInput, expectedVersion?: number): Promise<TaskRow> {
  return withTx(ctx.db, async (tx) => {
    const { rows } = await tx.query<TaskRow>('SELECT * FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    const task = rows[0];
    if (!task) throw notFound('Task');
    const job = await fetchJob(tx, task.job_id, ctx.principal);
    await assertTaskAccess(tx, ctx.principal, job, task.department, 'change its tasks');
    if (expectedVersion !== undefined && expectedVersion !== task.version) {
      throw preconditionFailed(`task is at version ${task.version}, request expected ${expectedVersion}`, { currentVersion: task.version });
    }
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const next = { ...task };
    const apply = <K extends keyof TaskRow>(field: string, col: K, value: TaskRow[K] | undefined) => {
      if (value === undefined) return;
      const from = task[col] instanceof Date ? (task[col] as Date).toISOString() : task[col];
      const to = value instanceof Date ? value.toISOString() : value;
      if (from === to) return;
      next[col] = value;
      changes[field] = { from, to };
    };
    apply('status', 'status', patch.status);
    apply('title', 'title', patch.title);
    apply('description', 'description', patch.description);
    apply('assignee', 'assignee', patch.assignee);
    apply('dueAt', 'due_at', patch.dueAt === undefined ? undefined : patch.dueAt === null ? null : new Date(patch.dueAt));
    if (!Object.keys(changes).length) return task;

    const completedAt = next.status === 'done' ? (task.completed_at ?? new Date()) : null;
    const { rows: updated } = await tx.query<TaskRow>(
      `UPDATE tasks SET status = $2, title = $3, description = $4, assignee = $5, due_at = $6, completed_at = $7,
              version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
      [taskId, next.status, next.title, next.description, next.assignee, next.due_at, completedAt],
    );
    const view = taskView(updated[0]!);
    await ev(ctx, tx, 'task.updated', task.job_id, { task: view, changes });
    if (changes.status && next.status === 'done') await ev(ctx, tx, 'task.completed', task.job_id, { task: view });
    return updated[0]!;
  });
}

// ---------------------------------------------------------------------------
// Holds
// ---------------------------------------------------------------------------

export interface AddHoldInput {
  type: string;
  reason?: string | null;
  ownerDepartment?: string | null;
  expectedClearAt?: string | null;
}

export async function addHold(ctx: Ctx, jobId: string, input: AddHoldInput): Promise<HoldRow> {
  return withTx(ctx.db, async (tx) => {
    const job = await lockJob(tx, jobId, ctx.principal);
    if (isTerminal(job.stage_category)) throw conflict('job_closed', `job is ${job.stage_category}`);
    await assertMayChangeJob(tx, ctx.principal, job, 'put it on hold');
    const { rows } = await tx.query<HoldRow>(
      `INSERT INTO holds (id, job_id, type, reason, owner_department, expected_clear_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [newId('hld'), jobId, input.type, input.reason ?? null, input.ownerDepartment ?? null, input.expectedClearAt ?? null, ctx.principal.clientId],
    );
    await bumpVersion(tx, jobId);
    await syncPause(tx, jobId);
    await ev(ctx, tx, 'hold.added', jobId, { hold: holdView(rows[0]!) });
    return rows[0]!;
  });
}

export async function clearHolds(ctx: Ctx, jobId: string, sel: { holdIds?: string[]; types?: string[]; note?: string | null }): Promise<HoldRow[]> {
  if (!sel.holdIds?.length && !sel.types?.length) throw badRequest('selector_required', 'give holdIds and/or types');
  return withTx(ctx.db, async (tx) => {
    const p = ctx.principal;
    const job = await lockJob(tx, jobId, p);
    await assertMayChangeJob(tx, p, job, 'clear its holds');
    // People in the field may only lift holds they put on themselves (e.g. "customer not home").
    // Holds from the workflow or the office, such as an 811 locate, are cleared by the office or the integration.
    const fieldOnly = FIELD_ROLES.has(p.role);
    if (fieldOnly) {
      const { rows: others } = await tx.query<{ type: string }>(
        `SELECT type FROM holds WHERE job_id = $1 AND cleared_at IS NULL AND created_by <> $4
           AND (($2::text[] IS NOT NULL AND id = ANY($2)) OR ($3::text[] IS NOT NULL AND type = ANY($3)))`,
        [jobId, sel.holdIds?.length ? sel.holdIds : null, sel.types?.length ? sel.types : null, p.clientId],
      );
      if (others.length) {
        throw forbidden(`only the office can clear ${[...new Set(others.map((o) => o.type.replaceAll('_', ' ')))].join(', ')}: you can clear holds you added yourself`);
      }
    }
    const { rows } = await tx.query<HoldRow>(
      `UPDATE holds SET cleared_at = now(), cleared_by = $4, clear_note = $5
       WHERE job_id = $1 AND cleared_at IS NULL
         AND (($2::text[] IS NOT NULL AND id = ANY($2)) OR ($3::text[] IS NOT NULL AND type = ANY($3)))
       RETURNING *`,
      [jobId, sel.holdIds?.length ? sel.holdIds : null, sel.types?.length ? sel.types : null, p.clientId, sel.note ?? null],
    );
    if (!rows.length) throw conflict('no_matching_holds', 'no open holds matched');
    await bumpVersion(tx, jobId);
    await syncPause(tx, jobId);
    for (const h of rows) await ev(ctx, tx, 'hold.cleared', jobId, { hold: holdView(h) });
    return rows;
  });
}
