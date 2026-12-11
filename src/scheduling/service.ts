import { withTx, type Queryable, type Tx } from '../db/pool.js';
import { actorOf, orgScope, type Principal } from '../auth/principal.js';
import { emitEvent } from '../events/emit.js';
import { newId } from '../lib/ids.js';
import { badRequest, conflict, forbidden, notFound, preconditionFailed } from '../lib/errors.js';
import { isTerminal } from '../workflow/definition.js';
import { fetchJob, jobView } from '../jobs/repo.js';
import type { Ctx } from '../jobs/service.js';

export type AssignmentStatus = 'scheduled' | 'en_route' | 'on_site' | 'completed' | 'cancelled';

/** Allowed assignment status moves; completed and cancelled are final. */
const STATUS_FLOW: Record<AssignmentStatus, AssignmentStatus[]> = {
  scheduled: ['en_route', 'on_site', 'completed', 'cancelled'],
  en_route: ['scheduled', 'on_site', 'cancelled'],
  on_site: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

/** Roles that plan work (create and move assignments) rather than only report progress on them. */
const PLANNERS = new Set(['admin', 'dispatcher', 'department_lead', 'service']);

export interface CrewRow {
  id: string;
  key: string;
  name: string;
  org_id: string;
  department: string | null;
  active: boolean;
  created_at: Date;
  members: { clientId: string; name: string; isLead: boolean }[];
}

export interface AssignmentRow {
  id: string;
  job_id: string;
  crew_id: string;
  window_start: Date;
  window_end: Date;
  estimated_minutes: number | null;
  status: AssignmentStatus;
  notes: string | null;
  created_by: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export const crewView = (c: CrewRow) => ({
  id: c.id,
  key: c.key,
  name: c.name,
  orgId: c.org_id,
  department: c.department,
  active: c.active,
  members: c.members,
  createdAt: c.created_at.toISOString(),
});

export const assignmentView = (a: AssignmentRow) => ({
  id: a.id,
  jobId: a.job_id,
  crewId: a.crew_id,
  windowStart: a.window_start.toISOString(),
  windowEnd: a.window_end.toISOString(),
  estimatedMinutes: a.estimated_minutes,
  status: a.status,
  notes: a.notes,
  createdBy: a.created_by,
  version: a.version,
  createdAt: a.created_at.toISOString(),
  updatedAt: a.updated_at.toISOString(),
});

const CREW_SELECT = `
  SELECT c.*, COALESCE((SELECT json_agg(json_build_object('clientId', m.client_id, 'name', ac.name, 'isLead', m.is_lead) ORDER BY m.is_lead DESC, ac.name)
                        FROM crew_members m JOIN api_clients ac ON ac.id = m.client_id WHERE m.crew_id = c.id), '[]') AS members
  FROM crews c`;

export async function listCrews(q: Queryable, p: Principal, f: { department?: string; active?: boolean } = {}) {
  const { rows } = await q.query<CrewRow>(
    `${CREW_SELECT} WHERE ($1::text IS NULL OR c.org_id = $1) AND ($2::text IS NULL OR c.department = $2) AND ($3::boolean IS NULL OR c.active = $3)
     ORDER BY c.key`,
    [orgScope(p), f.department ?? null, f.active ?? null],
  );
  return rows;
}

export async function getCrew(q: Queryable, id: string, p?: Principal): Promise<CrewRow> {
  const { rows } = await q.query<CrewRow>(`${CREW_SELECT} WHERE c.id = $1`, [id]);
  const crew = rows[0];
  const org = p ? orgScope(p) : null;
  if (!crew || (org && crew.org_id !== org)) throw notFound('Crew');
  return crew;
}

export async function createCrew(q: Queryable, input: { key: string; name: string; orgId: string; department?: string | null }) {
  const id = newId('crw');
  await q.query('INSERT INTO crews (id, key, name, org_id, department) VALUES ($1, $2, $3, $4, $5)', [id, input.key, input.name, input.orgId, input.department ?? null]);
  return getCrew(q, id);
}

export async function updateCrew(q: Queryable, id: string, patch: { name?: string; department?: string | null; active?: boolean }) {
  const { rowCount } = await q.query(
    `UPDATE crews SET name = COALESCE($2, name), department = CASE WHEN $5 THEN $3 ELSE department END, active = COALESCE($4, active) WHERE id = $1`,
    [id, patch.name ?? null, patch.department ?? null, patch.active ?? null, patch.department !== undefined],
  );
  if (!rowCount) throw notFound('Crew');
  return getCrew(q, id);
}

export async function setCrewMember(q: Queryable, crewId: string, clientId: string, isLead: boolean) {
  const crew = await getCrew(q, crewId);
  const { rows } = await q.query<{ role: string; org_id: string | null }>('SELECT role, org_id FROM api_clients WHERE id = $1', [clientId]);
  const client = rows[0];
  if (!client) throw notFound('Client');
  if (client.role === 'contractor' && client.org_id !== crew.org_id) throw conflict('org_mismatch', "a contractor can only join their own org's crews");
  await q.query(
    `INSERT INTO crew_members (crew_id, client_id, is_lead) VALUES ($1, $2, $3)
     ON CONFLICT (crew_id, client_id) DO UPDATE SET is_lead = EXCLUDED.is_lead`,
    [crewId, clientId, isLead],
  );
  return getCrew(q, crewId);
}

export async function removeCrewMember(q: Queryable, crewId: string, clientId: string) {
  const { rowCount } = await q.query('DELETE FROM crew_members WHERE crew_id = $1 AND client_id = $2', [crewId, clientId]);
  if (!rowCount) throw notFound('Crew member');
  return getCrew(q, crewId);
}

async function isCrewMember(q: Queryable, crewId: string, clientId: string): Promise<boolean> {
  const { rowCount } = await q.query('SELECT 1 FROM crew_members WHERE crew_id = $1 AND client_id = $2', [crewId, clientId]);
  return !!rowCount;
}

/** Other active bookings of the same crew that overlap the window (double-booking is a warning, not an error). */
async function findConflicts(q: Queryable, crewId: string, start: Date, end: Date, excludeId?: string) {
  const { rows } = await q.query<AssignmentRow & { job_number: string }>(
    `SELECT a.*, j.number AS job_number FROM assignments a JOIN jobs j ON j.id = a.job_id
     WHERE a.crew_id = $1 AND a.status NOT IN ('cancelled', 'completed') AND a.id IS DISTINCT FROM $4
       AND tstzrange(a.window_start, a.window_end) && tstzrange($2, $3)
     ORDER BY a.window_start`,
    [crewId, start, end, excludeId ?? null],
  );
  return rows.map((a) => ({ assignmentId: a.id, jobId: a.job_id, jobNumber: a.job_number, windowStart: a.window_start.toISOString(), windowEnd: a.window_end.toISOString() }));
}

function parseWindow(start: string, end: string) {
  const s = new Date(start);
  const e = new Date(end);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) throw badRequest('invalid_window', 'windowStart and windowEnd must be ISO date-times');
  if (e <= s) throw badRequest('invalid_window', 'windowEnd must be after windowStart');
  return [s, e] as const;
}

const ev = (ctx: Ctx, tx: Tx, type: string, jobId: string, data: Record<string, unknown>) =>
  emitEvent(tx, { type, jobId, actor: actorOf(ctx.principal), requestId: ctx.requestId, data });

export interface CreateAssignmentInput {
  crewId: string;
  windowStart: string;
  windowEnd: string;
  estimatedMinutes?: number | null;
  notes?: string | null;
  /** Allow booking a crew from a different org than the job is assigned to (reassigns the job). */
  reassignOrg?: boolean;
}

export async function createAssignment(ctx: Ctx, jobId: string, input: CreateAssignmentInput) {
  if (!PLANNERS.has(ctx.principal.role)) throw forbidden(`role '${ctx.principal.role}' cannot schedule crews`);
  const [start, end] = parseWindow(input.windowStart, input.windowEnd);
  return withTx(ctx.db, async (tx) => {
    await tx.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [jobId]);
    const job = await fetchJob(tx, jobId, ctx.principal);
    if (isTerminal(job.stage_category)) throw conflict('job_closed', `job is ${job.stage_category}`);
    const crew = await getCrew(tx, input.crewId);
    if (!crew.active) throw conflict('crew_inactive', `crew '${crew.key}' is inactive`);

    // Booking a crew makes the job visible to (and workable by) the crew's org.
    if (job.assigned_org_id !== crew.org_id) {
      if (job.assigned_org_id && !input.reassignOrg) {
        throw conflict('org_mismatch', `job is assigned to another org; pass reassignOrg: true to move it to the crew's org`, {
          jobOrgId: job.assigned_org_id, crewOrgId: crew.org_id,
        });
      }
      await tx.query('UPDATE jobs SET assigned_org_id = $2, version = version + 1, updated_at = now() WHERE id = $1', [jobId, crew.org_id]);
      const updated = await fetchJob(tx, jobId);
      await ev(ctx, tx, 'job.assigned', jobId, { job: jobView(updated), assignedOrgId: crew.org_id, previousOrgId: job.assigned_org_id });
    }

    const conflicts = await findConflicts(tx, crew.id, start, end);
    const { rows } = await tx.query<AssignmentRow>(
      `INSERT INTO assignments (id, job_id, crew_id, window_start, window_end, estimated_minutes, status, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'scheduled', $7, $8) RETURNING *`,
      [newId('asg'), jobId, crew.id, start, end, input.estimatedMinutes ?? null, input.notes ?? null, ctx.principal.clientId],
    );
    const assignment = rows[0]!;
    await ev(ctx, tx, 'assignment.created', jobId, { assignment: assignmentView(assignment), crew: { id: crew.id, key: crew.key, name: crew.name }, conflicts });
    return { assignment, conflicts };
  });
}

export interface UpdateAssignmentInput {
  crewId?: string;
  windowStart?: string;
  windowEnd?: string;
  estimatedMinutes?: number | null;
  status?: AssignmentStatus;
  notes?: string | null;
}

export async function getAssignment(q: Queryable, id: string, p: Principal): Promise<AssignmentRow> {
  const { rows } = await q.query<AssignmentRow>('SELECT * FROM assignments WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('Assignment');
  await fetchJob(q, rows[0].job_id, p); // scoping
  return rows[0];
}

export async function updateAssignment(ctx: Ctx, id: string, patch: UpdateAssignmentInput, expectedVersion?: number) {
  const p = ctx.principal;
  return withTx(ctx.db, async (tx) => {
    const { rows } = await tx.query<AssignmentRow>('SELECT * FROM assignments WHERE id = $1 FOR UPDATE', [id]);
    const current = rows[0];
    if (!current) throw notFound('Assignment');
    await fetchJob(tx, current.job_id, p);
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      throw preconditionFailed(`assignment is at version ${current.version}, request expected ${expectedVersion}`, { currentVersion: current.version });
    }
    const planning = ['crewId', 'windowStart', 'windowEnd', 'estimatedMinutes'].some((k) => k in patch);
    if (!PLANNERS.has(p.role)) {
      // Crew members report progress on their own bookings; they cannot re-plan them.
      if (planning) throw forbidden('only planners can move or re-crew an assignment');
      if (!(await isCrewMember(tx, current.crew_id, p.clientId))) throw forbidden('you are not on this crew');
    }
    if (current.status === 'completed' || current.status === 'cancelled') throw conflict('assignment_closed', `assignment is ${current.status}`);
    if (patch.status && patch.status !== current.status && !STATUS_FLOW[current.status].includes(patch.status)) {
      throw conflict('invalid_status_change', `cannot go from '${current.status}' to '${patch.status}'`, { allowed: STATUS_FLOW[current.status] });
    }

    const crewId = patch.crewId ?? current.crew_id;
    if (patch.crewId && patch.crewId !== current.crew_id) {
      const crew = await getCrew(tx, patch.crewId);
      const job = await fetchJob(tx, current.job_id);
      if (!crew.active) throw conflict('crew_inactive', `crew '${crew.key}' is inactive`);
      if (job.assigned_org_id && job.assigned_org_id !== crew.org_id) throw conflict('org_mismatch', "the new crew belongs to a different org than the job");
    }
    const [start, end] = parseWindow(patch.windowStart ?? current.window_start.toISOString(), patch.windowEnd ?? current.window_end.toISOString());

    const { rows: updated } = await tx.query<AssignmentRow>(
      `UPDATE assignments SET crew_id = $2, window_start = $3, window_end = $4,
              estimated_minutes = CASE WHEN $8 THEN $5 ELSE estimated_minutes END,
              status = COALESCE($6, status), notes = CASE WHEN $9 THEN $7 ELSE notes END,
              version = version + 1, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, crewId, start, end, patch.estimatedMinutes ?? null, patch.status ?? null, patch.notes ?? null, 'estimatedMinutes' in patch, 'notes' in patch],
    );
    const next = updated[0]!;
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const before = assignmentView(current);
    const after = assignmentView(next);
    for (const k of ['crewId', 'windowStart', 'windowEnd', 'estimatedMinutes', 'status', 'notes'] as const) {
      if (before[k] !== after[k]) changes[k] = { from: before[k], to: after[k] };
    }
    const conflicts = next.status === 'cancelled' ? [] : await findConflicts(tx, next.crew_id, next.window_start, next.window_end, next.id);
    if (Object.keys(changes).length) {
      await ev(ctx, tx, next.status === 'cancelled' ? 'assignment.cancelled' : 'assignment.updated', next.job_id, { assignment: after, changes, conflicts });
    }
    return { assignment: next, conflicts };
  });
}

export async function listJobAssignments(q: Queryable, jobId: string, p: Principal) {
  await fetchJob(q, jobId, p);
  const { rows } = await q.query<AssignmentRow>('SELECT * FROM assignments WHERE job_id = $1 ORDER BY window_start', [jobId]);
  return rows;
}

export interface ScheduleQuery {
  from?: string;
  to?: string;
  crewId?: string;
  department?: string;
  includeCancelled?: boolean;
}

const MAX_RANGE_DAYS = 31;

/** The dispatch board: bookings overlapping a time range, with job and crew summaries. */
export async function schedule(q: Queryable, p: Principal, f: ScheduleQuery) {
  const from = f.from ? new Date(f.from) : new Date(new Date().setUTCHours(0, 0, 0, 0));
  const to = f.to ? new Date(f.to) : new Date(from.getTime() + 7 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw badRequest('invalid_range', 'from/to must be ISO date-times with from < to');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) throw badRequest('invalid_range', `range cannot exceed ${MAX_RANGE_DAYS} days`);
  const { rows } = await q.query(
    `SELECT a.*, c.key AS crew_key, c.name AS crew_name, c.org_id AS crew_org_id, c.department AS crew_department,
            j.number AS job_number, j.title AS job_title, j.job_type, j.priority, j.stage, j.stage_category,
            j.department AS job_department, ST_AsGeoJSON(j.location)::jsonb AS job_location, j.address AS job_address,
            EXISTS (SELECT 1 FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL) AS job_on_hold
     FROM assignments a JOIN crews c ON c.id = a.crew_id JOIN jobs j ON j.id = a.job_id
     WHERE tstzrange(a.window_start, a.window_end) && tstzrange($1, $2)
       AND ($3 OR a.status <> 'cancelled')
       AND ($4::text IS NULL OR a.crew_id = $4)
       AND ($5::text IS NULL OR c.department = $5)
       AND ($6::text IS NULL OR c.org_id = $6)
     ORDER BY c.key, a.window_start`,
    [from, to, f.includeCancelled === true, f.crewId ?? null, f.department ?? null, orgScope(p)],
  );
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    items: rows.map((r) => ({
      ...assignmentView(r as AssignmentRow),
      crew: { id: r.crew_id, key: r.crew_key, name: r.crew_name, orgId: r.crew_org_id, department: r.crew_department },
      job: {
        id: r.job_id, number: r.job_number, title: r.job_title, jobType: r.job_type, priority: r.priority,
        stage: r.stage, stageCategory: r.stage_category, department: r.job_department,
        location: r.job_location, address: r.job_address, onHold: r.job_on_hold,
      },
    })),
  };
}

/** Jobs a field user works: those booked (non-cancelled) to any crew they belong to. */
export async function myJobIds(q: Queryable, clientId: string): Promise<string[]> {
  const { rows } = await q.query<{ job_id: string }>(
    `SELECT DISTINCT a.job_id FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id
     WHERE m.client_id = $1 AND a.status <> 'cancelled'`,
    [clientId],
  );
  return rows.map((r) => r.job_id);
}
