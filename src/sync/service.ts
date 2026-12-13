import { Ajv, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import type { TSchema } from 'typebox';
import { runAll, withTx, type Db } from '../db/pool.js';
import type { Principal } from '../auth/principal.js';
import { ApiError, badRequest } from '../lib/errors.js';
import { fetchJob, holdView, jobView, listHolds, listTasks, taskView } from '../jobs/repo.js';
import * as jobs from '../jobs/service.js';
import * as scheduling from '../scheduling/service.js';
import * as forms from '../forms/service.js';
import { attachmentView, listAttachments } from '../attachments/service.js';
import * as usage from '../usage/service.js';
import * as comments from '../comments/service.js';

const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (a: Ajv) => Ajv;

/** Roles that may act on jobs outside their own crew bookings when syncing. */
const PLANNERS = new Set(['admin', 'dispatcher', 'department_lead', 'service']);
/** Recently closed jobs stay on devices for a while so crews see the outcome. */
const CLOSED_RETENTION_DAYS = 7;

// ---------------------------------------------------------------------------
// Pull
// ---------------------------------------------------------------------------

/**
 * Everything a field device needs for its crew's jobs. With cursor 0 (or a
 * cursor from an older device install) it returns a full snapshot; otherwise
 * only jobs touched by events after the cursor. `jobIds` is always the full
 * current scope: the device drops any local job not in it (reassigned away,
 * removed from crew, closed long ago).
 */
export async function pull(db: Db, p: Principal, cursor: number) {
  const client = await db.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const head = (await client.query<{ head: number }>('SELECT COALESCE(max(seq), 0) AS head FROM events')).rows[0]!.head;
    const { rows: scopeRows } = await client.query<{ id: string; job_type: string }>(
      `SELECT j.id, j.job_type FROM jobs j
       WHERE j.id IN (SELECT a.job_id FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id
                      WHERE m.client_id = $1 AND a.status <> 'cancelled')
         AND ($2::text IS NULL OR j.assigned_org_id = $2)
         AND (j.closed_at IS NULL OR j.closed_at > now() - make_interval(days => $3))
       ORDER BY j.id`,
      [p.clientId, p.role === 'contractor' ? p.orgId : null, CLOSED_RETENTION_DAYS],
    );
    const jobIds = scopeRows.map((r) => r.id);
    const full = cursor <= 0 || cursor > head;
    let changed = jobIds;
    if (!full && jobIds.length) {
      const { rows } = await client.query<{ job_id: string }>(
        'SELECT DISTINCT job_id FROM events WHERE seq > $1 AND seq <= $2 AND job_id = ANY($3)',
        [cursor, head, jobIds],
      );
      changed = rows.map((r) => r.job_id);
    } else if (!full) {
      changed = [];
    }

    const bundles = [];
    for (const id of changed) {
      const [job, tasks, holds, assignments, submissions, attachments, entries, notes] = await runAll(client, [
        () => fetchJob(client, id, p),
        () => listTasks(client, id),
        () => listHolds(client, id, true),
        () => scheduling.listJobAssignments(client, id, p),
        () => forms.listSubmissions(client, id, p),
        () => listAttachments(client, id, p, {}),
        () => usage.listJobUsage(client, id, p),
        () => comments.listJobComments(client, id, p),
      ] as const);
      bundles.push({
        job: jobView(job),
        tasks: tasks.map(taskView),
        openHolds: holds.map(holdView),
        assignments: assignments.map(scheduling.assignmentView),
        forms: submissions.map(forms.submissionView),
        attachments: attachments.map(attachmentView),
        usage: entries.map(usage.usageView),
        comments: notes.map(comments.commentView),
      });
    }
    const jobTypes = [...new Set(scopeRows.map((r) => r.job_type))];
    const templates = (await forms.latestTemplates(client)).filter((t) => t.job_types.length === 0 || t.job_types.some((jt) => jobTypes.includes(jt)));
    await client.query('COMMIT');
    return {
      cursor: head,
      full,
      serverTime: new Date().toISOString(),
      jobIds,
      jobs: bundles,
      formTemplates: templates.map(forms.templateView),
      usageCodes: (await usage.listCodes(client, { active: true })).map(usage.codeView),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

export const COMMAND_TYPES = ['transition', 'updateJob', 'updateTask', 'updateAssignment', 'submitForm', 'addHold', 'clearHolds', 'recordUsage', 'updateUsage', 'addComment'] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export interface Command {
  id: string;
  type: CommandType;
  jobId?: string;
  taskId?: string;
  assignmentId?: string;
  usageId?: string;
  /** updateJob: the job version the device started from (a mismatch is a warning). updateUsage: the entry version (a mismatch rejects it). */
  baseVersion?: number;
  payload: Record<string, unknown>;
  clientTime?: string;
}

export interface CommandResult {
  id: string;
  type: string;
  status: 'applied' | 'rejected';
  duplicate: boolean;
  warnings: string[];
  error?: { status: number; code: string; title: string; details?: Record<string, unknown> };
  job?: { id: string; version: number; stage: string };
}

const SCOPE_FOR: Record<CommandType, string> = {
  transition: 'jobs:transition',
  updateJob: 'jobs:write',
  updateTask: 'jobs:write',
  updateAssignment: 'jobs:write',
  submitForm: 'jobs:write',
  addHold: 'jobs:write',
  clearHolds: 'jobs:write',
  recordUsage: 'jobs:write',
  updateUsage: 'jobs:write',
  addComment: 'jobs:write',
};

/** Payload validators, built from the same schemas as the matching REST endpoints. */
export function compilePayloadValidators(schemas: Record<CommandType, TSchema>) {
  const ajv = addFormats(new Ajv({ allErrors: true, strict: false }));
  return Object.fromEntries(Object.entries(schemas).map(([k, s]) => [k, ajv.compile(s)])) as Record<CommandType, ValidateFunction>;
}

async function execute(ctx: jobs.Ctx, c: Command, warnings: string[]): Promise<string | undefined> {
  const need = (field: 'jobId' | 'taskId' | 'assignmentId' | 'usageId') => {
    if (!c[field]) throw badRequest('invalid_command', `${c.type} needs ${field}`);
    return c[field]!;
  };
  const p = c.payload as never;
  switch (c.type) {
    case 'transition':
      return (await jobs.transitionJob(ctx, need('jobId'), p)).id;
    case 'updateJob': {
      const id = need('jobId');
      if (c.baseVersion !== undefined) {
        const current = await fetchJob(ctx.db, id, ctx.principal);
        if (current.version !== c.baseVersion) warnings.push(`stale_base_version: job changed from v${c.baseVersion} to v${current.version} while offline; your fields were merged over it`);
      }
      return (await jobs.updateJob(ctx, id, p)).id;
    }
    case 'updateTask':
      return (await jobs.updateTask(ctx, need('taskId'), p)).job_id;
    case 'updateAssignment':
      return (await scheduling.updateAssignment(ctx, need('assignmentId'), p)).assignment.job_id;
    case 'submitForm': {
      const payload = c.payload as unknown as forms.SubmitInput;
      const res = await forms.submitForm(ctx, need('jobId'), { ...payload, clientSubmissionId: payload.clientSubmissionId ?? c.id });
      if (!res.created) warnings.push('form_already_submitted');
      return res.submission.job_id;
    }
    case 'addHold':
      return (await jobs.addHold(ctx, need('jobId'), p)).job_id;
    case 'clearHolds':
      return (await jobs.clearHolds(ctx, need('jobId'), p))[0]?.job_id;
    case 'recordUsage': {
      const payload = c.payload as unknown as usage.RecordUsageInput;
      const res = await usage.recordUsage(ctx, need('jobId'), { ...payload, clientEntryId: payload.clientEntryId ?? c.id });
      if (!res.created) warnings.push('usage_already_recorded');
      return res.entry.job_id;
    }
    case 'updateUsage':
      // A correction made offline only lands if nobody changed the entry since (e.g. a reviewer approved it meanwhile).
      return (await usage.updateUsage(ctx, need('usageId'), p, c.baseVersion)).job_id;
    case 'addComment': {
      // The command id doubles as the note's clientCommentId, so a note sent online and then replayed is stored once.
      const payload = c.payload as unknown as comments.AddCommentInput;
      const res = await comments.postComment(ctx, need('jobId'), { ...payload, clientCommentId: payload.clientCommentId ?? c.id });
      if (!res.created) warnings.push('comment_already_added');
      return res.comment.job_id;
    }
  }
}

async function targetJobId(db: Db, c: Command): Promise<string | undefined> {
  if (c.jobId) return c.jobId;
  if (c.taskId) return (await db.query<{ job_id: string }>('SELECT job_id FROM tasks WHERE id = $1', [c.taskId])).rows[0]?.job_id;
  if (c.assignmentId) return (await db.query<{ job_id: string }>('SELECT job_id FROM assignments WHERE id = $1', [c.assignmentId])).rows[0]?.job_id;
  if (c.usageId) return (await db.query<{ job_id: string }>('SELECT job_id FROM usage_entries WHERE id = $1', [c.usageId])).rows[0]?.job_id;
  return undefined;
}

/**
 * Applies a device's queued commands in order. Each command is independent
 * (a rejection does not stop later ones) and applied at most once per command
 * id. Conflict policy: the server's rules win. Transitions are checked against
 * the job as it is now, and rejections come back with the reason so the
 * device can show it to the tech. Field updates merge key by key (last writer
 * wins per field), with a warning when the job changed while offline.
 */
export async function applyCommands(ctx: jobs.Ctx, commands: Command[], validators: Record<CommandType, ValidateFunction>): Promise<CommandResult[]> {
  // One replay at a time per client: two tabs or a retry racing the first attempt must not both apply a command.
  // The lock is held by this transaction (on its own connection) while the commands run; commit releases it.
  return withTx(ctx.db, async (lock) => {
    await lock.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sync:${ctx.principal.clientId}`]);
    return applyCommandsLocked(ctx, commands, validators);
  });
}

async function applyCommandsLocked(ctx: jobs.Ctx, commands: Command[], validators: Record<CommandType, ValidateFunction>): Promise<CommandResult[]> {
  const p = ctx.principal;
  const results: CommandResult[] = [];
  const scope = PLANNERS.has(p.role) ? null : new Set(await scheduling.myJobIds(ctx.db, p.clientId));

  for (const c of commands) {
    const stored = await ctx.db.query<{ result: CommandResult }>('SELECT result FROM sync_commands WHERE client_id = $1 AND command_id = $2', [p.clientId, c.id]);
    if (stored.rows[0]) {
      results.push({ ...stored.rows[0].result, duplicate: true });
      continue;
    }
    const warnings: string[] = [];
    let result: CommandResult;
    try {
      const validate = validators[c.type];
      if (!validate(c.payload)) {
        throw badRequest('invalid_payload', `invalid ${c.type} payload`, {
          problems: (validate.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message })),
        });
      }
      if (!p.scopes.includes(SCOPE_FOR[c.type])) throw new ApiError(403, 'forbidden', `missing scope: ${SCOPE_FOR[c.type]}`);
      const target = await targetJobId(ctx.db, c);
      if (!target) throw new ApiError(404, 'not_found', 'command target not found');
      if (scope && !scope.has(target)) throw new ApiError(403, 'not_assigned', 'this job is not booked to your crew');
      const jobId = (await execute(ctx, c, warnings)) ?? target;
      const job = await fetchJob(ctx.db, jobId);
      result = { id: c.id, type: c.type, status: 'applied', duplicate: false, warnings, job: { id: job.id, version: job.version, stage: job.stage } };
    } catch (err) {
      if (!(err instanceof ApiError)) {
        const code = (err as { code?: string }).code;
        // Constraint errors are deterministic answers; anything else is transient: not stored, so a retry re-runs it.
        if (code === '23503' || code === '23505' || code === '22P02') {
          err = new ApiError(code === '23505' ? 409 : 422, 'invalid_reference', (err as Error).message);
        } else {
          results.push({ id: c.id, type: c.type, status: 'rejected', duplicate: false, warnings, error: { status: 500, code: 'internal_error', title: 'Temporary server error; retry this command' } });
          continue;
        }
      }
      const e = err as ApiError;
      result = { id: c.id, type: c.type, status: 'rejected', duplicate: false, warnings, error: { status: e.status, code: e.code, title: e.message, ...(e.details ? { details: e.details } : {}) } };
    }
    await ctx.db.query(
      `INSERT INTO sync_commands (client_id, command_id, type, job_id, result) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (client_id, command_id) DO NOTHING`,
      [p.clientId, c.id, c.type, result.job?.id ?? c.jobId ?? null, result],
    );
    results.push(result);
  }
  return results;
}
