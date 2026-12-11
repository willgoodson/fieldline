import type { Queryable } from '../db/pool.js';
import { orgScope, type Principal } from '../auth/principal.js';
import { badRequest } from '../lib/errors.js';
import { fetchJobsByIds, JOB_SELECT, jobView, type JobRow } from '../jobs/repo.js';
import { assignmentView, type AssignmentRow } from './service.js';

const DAY = 86_400_000;
const MAX_RANGE_DAYS = 31;
const OPEN_JOBS_LIMIT = 100;

export interface MyWorkQuery { from?: string; to?: string }

/**
 * A field user's working view, in one call:
 *  - crews: the active crews they are on. A contractor on no crew gets all of their company's crews,
 *    so a contractor office login still sees the company's work.
 *  - bookings: those crews' non-cancelled bookings overlapping [from, to), each with the full job (stage name, SLA due time).
 *  - openJobs: open or active jobs not booked to those crews in the range. These are jobs in my or my crews' departments,
 *    or for contractors every open job assigned to their company. Most urgent first.
 */
export async function myWork(q: Queryable, p: Principal, f: MyWorkQuery) {
  const from = f.from ? new Date(f.from) : new Date(Date.now() - DAY);
  const to = f.to ? new Date(f.to) : new Date(from.getTime() + 9 * DAY);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw badRequest('invalid_range', 'from/to must be ISO date-times with from < to');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY) throw badRequest('invalid_range', `range cannot exceed ${MAX_RANGE_DAYS} days`);
  const org = orgScope(p);

  let { rows: crews } = await q.query<{ id: string; key: string; name: string; org_id: string; department: string | null; is_lead: boolean }>(
    `SELECT c.id, c.key, c.name, c.org_id, c.department, m.is_lead
     FROM crews c JOIN crew_members m ON m.crew_id = c.id
     WHERE m.client_id = $1 AND c.active AND ($2::text IS NULL OR c.org_id = $2)
     ORDER BY c.name`,
    [p.clientId, org],
  );
  if (!crews.length && org) {
    ({ rows: crews } = await q.query(
      `SELECT id, key, name, org_id, department, false AS is_lead FROM crews WHERE org_id = $1 AND active ORDER BY name`, [org],
    ));
  }
  const crewIds = crews.map((c) => c.id);

  const { rows: bookingRows } = await q.query<AssignmentRow>(
    `SELECT a.* FROM assignments a
     WHERE a.crew_id = ANY($1) AND a.status <> 'cancelled' AND tstzrange(a.window_start, a.window_end) && tstzrange($2, $3)
     ORDER BY a.window_start, a.id`,
    [crewIds, from, to],
  );
  const jobs = new Map((await fetchJobsByIds(q, [...new Set(bookingRows.map((b) => b.job_id))])).map((j) => [j.id, jobView(j)]));
  const crewById = new Map(crews.map((c) => [c.id, c]));

  const departments = [...new Set([...p.departments, ...crews.map((c) => c.department).filter((d): d is string => !!d)])];
  const { rows: openRows } = await q.query<JobRow>(
    `${JOB_SELECT}
     WHERE j.stage_category IN ('open', 'active')
       AND NOT (j.id = ANY($1))
       AND (CASE WHEN $2::text IS NOT NULL THEN j.assigned_org_id = $2 ELSE j.department = ANY($3) END)
     ORDER BY CASE j.priority WHEN 'emergency' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
              j.sla_due_at NULLS LAST, j.created_at
     LIMIT ${OPEN_JOBS_LIMIT}`,
    [[...jobs.keys()], org, departments],
  );

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    crews: crews.map((c) => ({ id: c.id, key: c.key, name: c.name, orgId: c.org_id, department: c.department, isLead: c.is_lead })),
    bookings: bookingRows.map((b) => {
      const c = crewById.get(b.crew_id)!;
      return { ...assignmentView(b), crew: { id: c.id, key: c.key, name: c.name }, job: jobs.get(b.job_id)! };
    }),
    openJobs: openRows.map(jobView),
  };
}
