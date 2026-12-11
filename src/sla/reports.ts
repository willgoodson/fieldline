import type { Queryable } from '../db/pool.js';
import { forbidden } from '../lib/errors.js';
import type { Principal } from '../auth/principal.js';
import { fetchJob } from '../jobs/repo.js';

/** Reports are internal: contractors see their own jobs' history, not company-wide performance. */
export function assertInternal(p: Principal) {
  if (p.role === 'contractor') throw forbidden('reports are not available to contractors');
}

const GROUP_COLUMNS = { department: "COALESCE(h.department, 'none')", stage: 'h.stage', jobType: 'j.job_type' } as const;
export type SlaGroupBy = keyof typeof GROUP_COLUMNS;

export interface SlaQuery {
  from: string;
  to: string;
  groupBy?: SlaGroupBy;
  department?: string;
  jobType?: string;
}

/**
 * SLA performance of stage stints that ended in [from, to). Working time is
 * wall-clock time in the stage minus time spent on hold. Only stages that have
 * an SLA count towards breach rate; all count towards durations.
 */
export async function slaSummary(q: Queryable, f: SlaQuery) {
  const group = GROUP_COLUMNS[f.groupBy ?? 'department'];
  const { rows } = await q.query<{
    key: string; stints: number; with_sla: number; breached: number; median_h: number | null; p90_h: number | null; avg_paused_h: number | null;
  }>(
    `SELECT ${group} AS key,
            count(*)::int AS stints,
            count(*) FILTER (WHERE h.sla_due_at IS NOT NULL)::int AS with_sla,
            count(*) FILTER (WHERE h.breached)::int AS breached,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY w.hours) AS median_h,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY w.hours) AS p90_h,
            avg(h.paused_seconds) / 3600.0 AS avg_paused_h
     FROM job_stage_history h
     JOIN jobs j ON j.id = h.job_id
     CROSS JOIN LATERAL (SELECT greatest(0, extract(epoch FROM h.exited_at - h.entered_at) - h.paused_seconds) / 3600.0 AS hours) w
     WHERE h.exited_at >= $1 AND h.exited_at < $2 AND h.category IN ('open', 'active')
       AND ($3::text IS NULL OR h.department = $3) AND ($4::text IS NULL OR j.job_type = $4)
     GROUP BY 1 ORDER BY 1`,
    [f.from, f.to, f.department ?? null, f.jobType ?? null],
  );
  const round = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);
  return {
    from: f.from,
    to: f.to,
    groupBy: f.groupBy ?? 'department',
    items: rows.map((r) => ({
      key: r.key,
      stints: r.stints,
      withSla: r.with_sla,
      breached: r.breached,
      breachRate: r.with_sla ? Math.round((r.breached / r.with_sla) * 1000) / 1000 : null,
      medianWorkingHours: round(r.median_h),
      p90WorkingHours: round(r.p90_h),
      avgHoursOnHold: round(r.avg_paused_h),
    })),
  };
}

/** Open work that is overdue or due within `withinHours`, most urgent first. Paused jobs are listed but flagged. */
export async function atRisk(q: Queryable, f: { withinHours: number; department?: string; jobType?: string; limit?: number }) {
  const { rows } = await q.query<{
    id: string; number: string; title: string; job_type: string; stage: string; department: string | null; priority: string;
    sla_due_at: Date; sla_paused_at: Date | null; stage_entered_at: Date; open_hold_types: string[] | null;
  }>(
    `SELECT j.id, j.number, j.title, j.job_type, j.stage, j.department, j.priority, j.sla_due_at, j.sla_paused_at, j.stage_entered_at,
            (SELECT array_agg(DISTINCT h.type) FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL) AS open_hold_types
     FROM jobs j
     WHERE j.stage_category IN ('open', 'active') AND j.sla_due_at IS NOT NULL
       AND j.sla_due_at < now() + make_interval(hours => $1)
       AND ($2::text IS NULL OR j.department = $2) AND ($3::text IS NULL OR j.job_type = $3)
     ORDER BY (j.sla_paused_at IS NOT NULL), j.sla_due_at LIMIT $4`,
    [f.withinHours, f.department ?? null, f.jobType ?? null, Math.min(f.limit ?? 200, 1000)],
  );
  const now = Date.now();
  return {
    items: rows.map((r) => {
      // While paused, the clock is frozen at the moment the pause began.
      const effectiveNow = r.sla_paused_at ? r.sla_paused_at.getTime() : now;
      const minutesLeft = Math.round((r.sla_due_at.getTime() - effectiveNow) / 60_000);
      return {
        jobId: r.id,
        number: r.number,
        title: r.title,
        jobType: r.job_type,
        stage: r.stage,
        department: r.department,
        priority: r.priority,
        slaDueAt: r.sla_due_at.toISOString(),
        minutesLeft,
        overdue: minutesLeft < 0,
        paused: r.sla_paused_at !== null,
        openHoldTypes: r.open_hold_types ?? [],
        inStageSince: r.stage_entered_at.toISOString(),
      };
    }),
  };
}

/** Jobs created, completed and cancelled per day or week. */
export async function throughput(q: Queryable, f: { from: string; to: string; interval: 'day' | 'week'; jobType?: string }) {
  const { rows } = await q.query<{ bucket: Date; job_type: string; created: number; completed: number; cancelled: number }>(
    `WITH buckets AS (
       SELECT date_trunc($3, created_at) AS bucket, job_type, 1 AS created, 0 AS completed, 0 AS cancelled
       FROM jobs WHERE created_at >= $1 AND created_at < $2
       UNION ALL
       SELECT date_trunc($3, closed_at), job_type, 0, (stage_category = 'done')::int, (stage_category = 'cancelled')::int
       FROM jobs WHERE closed_at >= $1 AND closed_at < $2)
     SELECT bucket, job_type, sum(created)::int AS created, sum(completed)::int AS completed, sum(cancelled)::int AS cancelled
     FROM buckets WHERE ($4::text IS NULL OR job_type = $4) GROUP BY 1, 2 ORDER BY 1, 2`,
    [f.from, f.to, f.interval, f.jobType ?? null],
  );
  return {
    interval: f.interval,
    items: rows.map((r) => ({ bucket: r.bucket.toISOString(), jobType: r.job_type, created: r.created, completed: r.completed, cancelled: r.cancelled })),
  };
}

export async function stageHistory(q: Queryable, jobId: string, p: Principal) {
  await fetchJob(q, jobId, p);
  const { rows } = await q.query<{
    stage: string; category: string; department: string | null; entered_at: Date; exited_at: Date | null; entered_by: string | null;
    exited_by: string | null; sla_due_at: Date | null; paused_seconds: number; breached: boolean | null;
  }>('SELECT * FROM job_stage_history WHERE job_id = $1 ORDER BY entered_at, id', [jobId]);
  return {
    items: rows.map((r) => ({
      stage: r.stage,
      category: r.category,
      department: r.department,
      enteredAt: r.entered_at.toISOString(),
      exitedAt: r.exited_at?.toISOString() ?? null,
      enteredBy: r.entered_by,
      exitedBy: r.exited_by,
      slaDueAt: r.sla_due_at?.toISOString() ?? null,
      hoursOnHold: Math.round((r.paused_seconds / 3600) * 100) / 100,
      breached: r.breached,
    })),
  };
}
