import { withTx, type Db, type Tx } from '../db/pool.js';
import { emitEvent } from '../events/emit.js';
import { fetchJob, jobView } from '../jobs/repo.js';

/**
 * SLA clock. Each stint in a stage is a row in job_stage_history. While a job
 * has an open hold the clock is paused (jobs.sla_paused_at); when the last hold
 * clears, the due time moves out by the paused duration. A stint is breached if
 * it ends after its (pushed-out) due time.
 */

/** Starts a stint for the job's current stage. Call after the job row reflects the new stage. */
export async function openStint(tx: Tx, jobId: string, enteredBy: string | null) {
  await tx.query(
    `INSERT INTO job_stage_history (job_id, workflow_id, stage, category, department, entered_at, entered_by, sla_due_at)
     SELECT id, workflow_id, stage, stage_category, department, stage_entered_at, $2, sla_due_at FROM jobs WHERE id = $1`,
    [jobId, enteredBy],
  );
}

/** Ends the current stint (resuming any pause first, so paused time never counts against it). */
export async function closeStint(tx: Tx, jobId: string, exitedBy: string | null) {
  await resume(tx, jobId);
  await tx.query(
    `UPDATE job_stage_history SET exited_at = now(), exited_by = $2, breached = (sla_due_at IS NOT NULL AND sla_due_at < now())
     WHERE job_id = $1 AND exited_at IS NULL`,
    [jobId, exitedBy],
  );
}

async function resume(tx: Tx, jobId: string) {
  await tx.query(
    `WITH paused AS (
       SELECT id, greatest(0, extract(epoch FROM now() - sla_paused_at))::int AS secs FROM jobs WHERE id = $1 AND sla_paused_at IS NOT NULL
     ), job AS (
       UPDATE jobs j SET sla_due_at = j.sla_due_at + make_interval(secs => p.secs), sla_paused_at = NULL
       FROM paused p WHERE j.id = p.id RETURNING j.id, j.sla_due_at, p.secs
     )
     UPDATE job_stage_history h SET sla_due_at = job.sla_due_at, paused_seconds = h.paused_seconds + job.secs
     FROM job WHERE h.job_id = job.id AND h.exited_at IS NULL`,
    [jobId],
  );
}

/** Pauses or resumes the clock to match whether the job has open holds. Call after any hold or stage change. */
export async function syncPause(tx: Tx, jobId: string) {
  const { rows } = await tx.query<{ open_holds: number; paused: boolean; live: boolean }>(
    `SELECT (SELECT count(*)::int FROM holds WHERE job_id = j.id AND cleared_at IS NULL) AS open_holds,
            j.sla_paused_at IS NOT NULL AS paused, j.stage_category IN ('open', 'active') AS live
     FROM jobs j WHERE j.id = $1`,
    [jobId],
  );
  const s = rows[0];
  if (!s) return;
  if (s.open_holds > 0 && !s.paused && s.live) await tx.query('UPDATE jobs SET sla_paused_at = now() WHERE id = $1', [jobId]);
  else if ((s.open_holds === 0 || !s.live) && s.paused) await resume(tx, jobId);
}

/**
 * Emits `job.sla_breached` once per stint whose due time has passed while the
 * clock is running. Safe to run from several workers (SKIP LOCKED).
 */
export async function notifyBreaches(db: Db, limit = 100): Promise<number> {
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<{ id: number; job_id: string; stage: string; sla_due_at: Date }>(
      `SELECT h.id, h.job_id, h.stage, j.sla_due_at FROM job_stage_history h JOIN jobs j ON j.id = h.job_id
       WHERE h.exited_at IS NULL AND h.breach_notified_at IS NULL AND j.sla_paused_at IS NULL
         AND j.sla_due_at < now() AND j.stage_category IN ('open', 'active')
       ORDER BY j.sla_due_at LIMIT $1 FOR UPDATE OF h SKIP LOCKED`,
      [limit],
    );
    for (const r of rows) {
      const job = await fetchJob(tx, r.job_id);
      await emitEvent(tx, {
        type: 'job.sla_breached',
        jobId: r.job_id,
        actor: { clientId: 'system', name: 'sla-monitor', role: 'service' },
        data: {
          job: jobView(job),
          stage: r.stage,
          department: job.department,
          slaDueAt: r.sla_due_at.toISOString(),
          overdueMinutes: Math.round((Date.now() - r.sla_due_at.getTime()) / 60_000),
        },
      });
      await tx.query('UPDATE job_stage_history SET breach_notified_at = now() WHERE id = $1', [r.id]);
    }
    return rows.length;
  });
}
