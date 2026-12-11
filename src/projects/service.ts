import { runAll, withTx, type Queryable, type Tx } from '../db/pool.js';
import { actorOf, orgScope, type Principal } from '../auth/principal.js';
import { emitEvent } from '../events/emit.js';
import { forbidden, notFound, unprocessable } from '../lib/errors.js';
import { fetchJob } from '../jobs/repo.js';
import type { Ctx } from '../jobs/service.js';

/** Roles that may change how jobs relate to each other. */
const PLANNERS = new Set(['admin', 'dispatcher', 'department_lead', 'service']);

export interface DependencyView {
  jobId: string;
  number: string;
  /** Null when the caller cannot see that job (another org's work). */
  title: string | null;
  jobType: string;
  stage: string | null;
  category: string;
  department: string | null;
  /** true once the depended-on job is done. A cancelled dependency never counts as met. */
  satisfied: boolean;
  note: string | null;
  createdAt: string;
}

interface DepRow {
  id: string;
  number: string;
  title: string;
  job_type: string;
  stage: string;
  stage_category: string;
  department: string | null;
  assigned_org_id: string | null;
  note: string | null;
  created_at: Date;
}

function depView(r: DepRow, p: Principal): DependencyView {
  const org = orgScope(p);
  const visible = !org || r.assigned_org_id === org;
  return {
    jobId: r.id,
    number: r.number,
    title: visible ? r.title : null,
    jobType: r.job_type,
    stage: visible ? r.stage : null,
    category: r.stage_category,
    department: r.department,
    satisfied: r.stage_category === 'done',
    note: r.note,
    createdAt: r.created_at.toISOString(),
  };
}

const DEP_COLUMNS = `j.id, j.number, j.title, j.job_type, j.stage, j.stage_category, j.department, j.assigned_org_id, d.note, d.created_at`;

export async function listDependencies(q: Queryable, jobId: string, p: Principal) {
  await fetchJob(q, jobId, p);
  const [on, blocking] = await runAll(q, [
    () => q.query<DepRow>(`SELECT ${DEP_COLUMNS} FROM job_dependencies d JOIN jobs j ON j.id = d.depends_on_id WHERE d.job_id = $1 ORDER BY j.number`, [jobId]),
    () => q.query<DepRow>(`SELECT ${DEP_COLUMNS} FROM job_dependencies d JOIN jobs j ON j.id = d.job_id WHERE d.depends_on_id = $1 ORDER BY j.number`, [jobId]),
  ] as const);
  const dependsOn = on.rows.map((r) => depView(r, p));
  return {
    dependsOn,
    blocking: blocking.rows.map((r) => depView(r, p)),
    ready: dependsOn.every((d) => d.satisfied),
  };
}

async function assertNoDependencyCycle(tx: Tx, jobId: string, dependsOnId: string) {
  // Adding jobId -> dependsOnId closes a loop if jobId is already reachable from dependsOnId.
  const { rowCount } = await tx.query(
    `WITH RECURSIVE reach AS (
       SELECT depends_on_id AS id FROM job_dependencies WHERE job_id = $1
       UNION SELECT d.depends_on_id FROM job_dependencies d JOIN reach r ON d.job_id = r.id)
     SELECT 1 FROM reach WHERE id = $2`,
    [dependsOnId, jobId],
  );
  if (rowCount) throw unprocessable('dependency_cycle', 'that dependency would create a cycle');
}

export async function addDependency(ctx: Ctx, jobId: string, dependsOnId: string, note: string | null) {
  const p = ctx.principal;
  if (!PLANNERS.has(p.role)) throw forbidden(`role '${p.role}' cannot change job dependencies`);
  if (jobId === dependsOnId) throw unprocessable('dependency_cycle', 'a job cannot depend on itself');
  return withTx(ctx.db, async (tx) => {
    const job = await fetchJob(tx, jobId, p);
    await fetchJob(tx, dependsOnId, p);
    if (job.stage_category === 'done' || job.stage_category === 'cancelled') {
      throw unprocessable('job_closed', `job is ${job.stage_category}; dependencies can no longer change`);
    }
    // Serialise dependency edits so two concurrent inserts cannot form a cycle together.
    await tx.query('SELECT pg_advisory_xact_lock(727003)');
    await assertNoDependencyCycle(tx, jobId, dependsOnId);
    const { rowCount } = await tx.query(
      'INSERT INTO job_dependencies (job_id, depends_on_id, note, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [jobId, dependsOnId, note, p.clientId],
    );
    if (rowCount) {
      await emitEvent(tx, { type: 'job.dependency_added', jobId, actor: actorOf(p), requestId: ctx.requestId, data: { jobId, dependsOnId, note } });
    }
    return { created: rowCount === 1, dependencies: await listDependencies(tx, jobId, p) };
  });
}

export async function removeDependency(ctx: Ctx, jobId: string, dependsOnId: string) {
  const p = ctx.principal;
  if (!PLANNERS.has(p.role)) throw forbidden(`role '${p.role}' cannot change job dependencies`);
  return withTx(ctx.db, async (tx) => {
    await fetchJob(tx, jobId, p);
    const { rowCount } = await tx.query('DELETE FROM job_dependencies WHERE job_id = $1 AND depends_on_id = $2', [jobId, dependsOnId]);
    if (!rowCount) throw notFound('Dependency');
    await emitEvent(tx, { type: 'job.dependency_removed', jobId, actor: actorOf(p), requestId: ctx.requestId, data: { jobId, dependsOnId } });
  });
}

/**
 * Project view over a parent job: progress of its children by category,
 * department and type, which children are blocked and why, and approved vs
 * pending time & materials. Contractors see only their org's children.
 */
export async function rollup(q: Queryable, jobId: string, p: Principal) {
  const parent = await fetchJob(q, jobId, p);
  const org = orgScope(p);
  const { rows: children } = await q.query<{
    id: string; number: string; title: string; job_type: string; stage: string; stage_category: string; department: string | null;
    sla_due_at: Date | null; open_holds: number; waiting_on: string[] | null; assigned_org_id: string | null;
  }>(
    `SELECT j.id, j.number, j.title, j.job_type, j.stage, j.stage_category, j.department, j.sla_due_at, j.assigned_org_id,
            (SELECT count(*)::int FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL) AS open_holds,
            (SELECT array_agg(b.number ORDER BY b.number) FROM job_dependencies d JOIN jobs b ON b.id = d.depends_on_id
              WHERE d.job_id = j.id AND b.stage_category <> 'done') AS waiting_on
     FROM jobs j WHERE j.parent_id = $1 AND ($2::text IS NULL OR j.assigned_org_id = $2) ORDER BY j.number`,
    [jobId, org],
  );
  const counts = { open: 0, active: 0, done: 0, cancelled: 0 };
  const byDepartment: Record<string, { open: number; active: number; done: number; cancelled: number }> = {};
  const byJobType: Record<string, { total: number; done: number }> = {};
  const now = Date.now();
  for (const c of children) {
    const cat = c.stage_category as keyof typeof counts;
    counts[cat]++;
    const dept = c.department ?? 'none';
    (byDepartment[dept] ??= { open: 0, active: 0, done: 0, cancelled: 0 })[cat]++;
    const t = (byJobType[c.job_type] ??= { total: 0, done: 0 });
    t.total++;
    if (cat === 'done') t.done++;
  }
  const countable = children.length - counts.cancelled;
  const ids = children.map((c) => c.id);
  const { rows: usage } = await q.query<{ code: string; kind: string; unit: string; status: string; quantity: string; entries: number }>(
    `SELECT code, kind, unit, status, sum(quantity)::text AS quantity, count(*)::int AS entries
     FROM usage_entries WHERE job_id = ANY($1) AND status IN ('submitted', 'approved')
     GROUP BY code, kind, unit, status ORDER BY code, status`,
    [[jobId, ...ids]],
  );
  return {
    jobId: parent.id,
    number: parent.number,
    title: parent.title,
    stage: parent.stage,
    children: {
      total: children.length,
      ...counts,
      percentComplete: countable ? Math.round((counts.done / countable) * 100) : 0,
      byDepartment,
      byJobType,
    },
    items: children.map((c) => ({
      id: c.id,
      number: c.number,
      title: c.title,
      jobType: c.job_type,
      stage: c.stage,
      category: c.stage_category,
      department: c.department,
      openHolds: c.open_holds,
      waitingOn: c.waiting_on ?? [],
      overdue: !!c.sla_due_at && c.sla_due_at.getTime() < now && (c.stage_category === 'open' || c.stage_category === 'active'),
    })),
    usage: usage.map((u) => ({ code: u.code, kind: u.kind, unit: u.unit, status: u.status, quantity: Number(u.quantity), entries: u.entries })),
  };
}
