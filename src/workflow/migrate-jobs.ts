import { withTx, type Db } from '../db/pool.js';
import { emitEvent, type Actor } from '../events/emit.js';
import { badRequest, notFound, unprocessable } from '../lib/errors.js';
import { fetchJob, jobView } from '../jobs/repo.js';
import { isTerminal } from './definition.js';
import { getVersion, latestPublished } from './repo.js';
import { closeStint, openStint, syncPause } from '../sla/clock.js';

export interface MigrationRequest {
  fromVersion: number;
  /** Defaults to the latest published version. */
  toVersion?: number;
  /** Old stage key -> new stage key. Stages not listed keep their key, if the new version has it. */
  stageMap?: Record<string, string>;
  /** Only these jobs; default is every open or active job on `fromVersion`. */
  jobIds?: string[];
  /** Report what would happen and change nothing. */
  dryRun?: boolean;
}

export interface MigrationResultItem {
  jobId: string;
  number: string;
  fromStage: string;
  toStage: string | null;
  ok: boolean;
  error?: string;
}

const MAX_JOBS = 1000;

/**
 * Moves jobs from one published version of a workflow to another. Jobs are
 * otherwise pinned to the version they were created under; this is the one
 * deliberate exception, for when an admin wants in-flight work on new rules.
 * Every job is checked first; nothing moves if any mapping is wrong, unless the
 * caller narrows `jobIds` to the ones that can move.
 */
export async function migrateJobs(db: Db, key: string, req: MigrationRequest, actor: Actor, requestId: string) {
  return withTx(db, async (tx) => {
    const from = await getVersion(tx, key, req.fromVersion);
    if (!from || from.status === 'draft') throw notFound(`Published version ${req.fromVersion} of workflow '${key}'`);
    const to = req.toVersion ? await getVersion(tx, key, req.toVersion) : await latestPublished(tx, key);
    if (!to || to.status === 'draft') throw notFound(`Published target version of workflow '${key}'`);
    if (to.id === from.id) throw badRequest('same_version', 'fromVersion and toVersion are the same');

    const fromStages = new Set(from.definition.stages.map((s) => s.key));
    const toStages = new Map(to.definition.stages.map((s) => [s.key, s]));
    const mapProblems: string[] = [];
    for (const [a, b] of Object.entries(req.stageMap ?? {})) {
      if (!fromStages.has(a)) mapProblems.push(`'${a}' is not a stage in v${from.version}`);
      const target = toStages.get(b);
      if (!target) mapProblems.push(`'${b}' is not a stage in v${to.version}`);
      else if (isTerminal(target.category)) mapProblems.push(`cannot map into '${b}': it is a ${target.category} stage`);
    }
    if (mapProblems.length) throw unprocessable('invalid_stage_map', 'stageMap is invalid', { problems: mapProblems });

    const { rows: jobs } = await tx.query<{ id: string; number: string; stage: string }>(
      `SELECT id, number, stage FROM jobs WHERE workflow_id = $1 AND stage_category IN ('open', 'active')
         AND ($2::text[] IS NULL OR id = ANY($2)) ORDER BY number LIMIT ${MAX_JOBS + 1} FOR UPDATE`,
      [from.id, req.jobIds ?? null],
    );
    if (jobs.length > MAX_JOBS) throw unprocessable('too_many_jobs', `migrate at most ${MAX_JOBS} jobs per call; pass jobIds to batch`);

    const items: MigrationResultItem[] = jobs.map((j) => {
      const target = req.stageMap?.[j.stage] ?? (toStages.has(j.stage) ? j.stage : null);
      return target
        ? { jobId: j.id, number: j.number, fromStage: j.stage, toStage: target, ok: true }
        : { jobId: j.id, number: j.number, fromStage: j.stage, toStage: null, ok: false, error: `stage '${j.stage}' does not exist in v${to.version}; add it to stageMap` };
    });
    const failed = items.filter((i) => !i.ok).length;
    const summary = { jobs: items.length, movable: items.length - failed, failed };
    const result = { dryRun: !!req.dryRun, fromVersion: from.version, toVersion: to.version, applied: false, summary, items };
    if (req.dryRun || failed || !items.length) return result;

    for (const item of items) {
      const stage = toStages.get(item.toStage!)!;
      const moved = item.toStage !== item.fromStage;
      if (moved) await closeStint(tx, item.jobId, null);
      await tx.query(
        `UPDATE jobs SET workflow_id = $2, stage = $3, stage_category = $4, department = $5,
                stage_entered_at = CASE WHEN $6 THEN now() ELSE stage_entered_at END,
                sla_due_at = CASE WHEN $6 THEN $7::timestamptz ELSE sla_due_at END,
                version = version + 1, updated_at = now()
         WHERE id = $1`,
        [item.jobId, to.id, stage.key, stage.category, stage.department ?? null, moved,
          stage.slaHours ? new Date(Date.now() + stage.slaHours * 3_600_000) : null],
      );
      if (moved) {
        await openStint(tx, item.jobId, null);
        await syncPause(tx, item.jobId);
      } else {
        await tx.query('UPDATE job_stage_history SET workflow_id = $2 WHERE job_id = $1 AND exited_at IS NULL', [item.jobId, to.id]);
      }
      const job = await fetchJob(tx, item.jobId);
      const data = { job: jobView(job), workflow: { key, fromVersion: from.version, toVersion: to.version }, from: item.fromStage, to: item.toStage };
      await emitEvent(tx, { type: 'job.workflow_migrated', jobId: item.jobId, actor, requestId, data });
      if (moved) {
        await emitEvent(tx, { type: 'job.stage_changed', jobId: item.jobId, actor, requestId, data: { ...data, transition: null, comment: `workflow migration v${from.version} → v${to.version}`, input: {} } });
      }
    }
    return { ...result, applied: true };
  });
}
