import { withTx, type Queryable, type Tx } from '../db/pool.js';
import { actorOf, type Principal } from '../auth/principal.js';
import { emitEvent } from '../events/emit.js';
import { newId } from '../lib/ids.js';
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { fetchJob, type JobRow } from '../jobs/repo.js';
import type { Ctx } from '../jobs/service.js';
import { resolveAudience, writeNotifications, type Audience } from './alerts.js';

/** People in the field. They never see office-only notes and cannot write them. */
export const FIELD_ROLES = new Set(['technician', 'contractor']);
export const EDIT_WINDOW_MINUTES = 15;
export const MAX_BODY = 5000;

export type Visibility = 'everyone' | 'office';

export const isField = (p: Pick<Principal, 'role'>) => FIELD_ROLES.has(p.role);

export interface CommentRow {
  id: string;
  job_id: string;
  author_client_id: string;
  author_name: string;
  author_role: string;
  body: string;
  visibility: Visibility;
  attachment_ids: string[];
  client_comment_id: string | null;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  deleted_by: string | null;
}

const COLUMNS = `id, job_id, author_client_id, author_name, author_role, body, visibility, attachment_ids,
  client_comment_id, created_at, edited_at, deleted_at, deleted_by`;

export interface AddCommentInput {
  body: string;
  visibility?: Visibility;
  /** Device-generated id: posting the same id again returns the first note instead of adding another. */
  clientCommentId?: string | null;
  attachmentIds?: string[];
}

/** API view. A deleted note keeps its place in the thread but shows no body. */
export function commentView(r: CommentRow) {
  const deleted = r.deleted_at !== null;
  return {
    id: r.id,
    jobId: r.job_id,
    author: { clientId: r.author_client_id, name: r.author_name, role: r.author_role },
    body: deleted ? null : r.body,
    visibility: r.visibility,
    attachmentIds: deleted ? [] : r.attachment_ids,
    clientCommentId: r.client_comment_id,
    createdAt: r.created_at.toISOString(),
    editedAt: r.edited_at?.toISOString() ?? null,
    deletedAt: r.deleted_at?.toISOString() ?? null,
    editableUntil: new Date(r.created_at.getTime() + EDIT_WINDOW_MINUTES * 60_000).toISOString(),
  };
}
export type CommentView = ReturnType<typeof commentView>;

/**
 * Event payload. The change feed is readable by technicians and (for their own jobs)
 * contractors, so an office-only note's text is left out of its events; the row keeps it.
 */
function eventView(r: CommentRow) {
  const v = commentView(r);
  return r.visibility === 'office' ? { ...v, body: null, bodyWithheld: true } : { ...v, bodyWithheld: false };
}

const ev = (ctx: Ctx, tx: Tx, type: string, r: CommentRow) =>
  emitEvent(tx, { type, jobId: r.job_id, actor: actorOf(ctx.principal), requestId: ctx.requestId, data: { comment: eventView(r) } });

/** Notes on a job, oldest first, as the caller may see them. The caller must already be allowed to see the job. */
export async function listJobComments(q: Queryable, jobId: string, p: Principal, opts: { after?: string; limit?: number } = {}): Promise<CommentRow[]> {
  const { rows } = await q.query<CommentRow>(
    `SELECT ${COLUMNS} FROM job_comments
     WHERE job_id = $1 AND ($2::text IS NULL OR id > $2) AND ($3 OR visibility = 'everyone')
     ORDER BY id LIMIT $4`,
    [jobId, opts.after ?? null, !isField(p), opts.limit ?? 1000],
  );
  return rows;
}

/** GET /jobs/:id/comments: the job's own scoping applies (contractors get 404 for other companies' jobs). */
export async function listComments(q: Queryable, jobId: string, p: Principal, opts: { after?: string; limit?: number }) {
  await fetchJob(q, jobId, p);
  return listJobComments(q, jobId, p, opts);
}

/** Loads a note the caller may see, or 404 (no existence leak for other companies' jobs or office notes). */
async function loadVisible(q: Queryable, id: string, p: Principal, lock = false): Promise<CommentRow> {
  const { rows } = await q.query<CommentRow>(`SELECT ${COLUMNS} FROM job_comments WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  const row = rows[0];
  if (!row || (row.visibility === 'office' && isField(p))) throw notFound('Note');
  try {
    await fetchJob(q, row.job_id, p);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) throw notFound('Note');
    throw err;
  }
  return row;
}

function cleanBody(body: unknown): string {
  const text = typeof body === 'string' ? body.trim() : '';
  if (!text) throw badRequest('empty_note', 'A note needs some text');
  if (text.length > MAX_BODY) throw badRequest('note_too_long', `A note can be at most ${MAX_BODY} characters`);
  return text;
}

const excerpt = (s: string, n = 120) => {
  const one = s.replace(/\s+/g, ' ');
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/**
 * Who hears about a new note. From the office: the crew booked on the job.
 * From the field: the current stage's department (dispatch when the stage has none).
 * Office-only notes alert no one, since the crew can't read them. Never the author.
 */
async function alertFor(ctx: Ctx, tx: Tx, job: JobRow, c: CommentRow) {
  if (c.visibility === 'office') return;
  const to: Audience = isField(ctx.principal)
    ? job.department ? { departments: [job.department] } : { roles: ['dispatcher'] }
    : { assignedCrew: true };
  const recipients = await resolveAudience(tx, job, to, [ctx.principal.clientId]);
  await writeNotifications(tx, recipients, job.id, `${c.author_name} left a note on ${job.number}: ${excerpt(c.body)}`);
}

/**
 * Adds a note to a job inside the caller's transaction: checks the caller may see the job,
 * de-duplicates on clientCommentId, emits `comment.added` and alerts the other side.
 * Returns `created: false` (and the first note) when the clientCommentId was already used.
 */
export async function addComment(tx: Tx, ctx: Ctx, jobId: string, input: AddCommentInput): Promise<{ comment: CommentRow; created: boolean }> {
  const p = ctx.principal;
  const job = await fetchJob(tx, jobId, p);
  const body = cleanBody(input.body);
  const visibility: Visibility = input.visibility ?? 'everyone';
  if (visibility !== 'everyone' && visibility !== 'office') throw badRequest('invalid_visibility', "visibility must be 'everyone' or 'office'");
  if (visibility === 'office' && isField(p)) throw forbidden('Only office users can post office-only notes');
  const clientCommentId = input.clientCommentId ?? null;

  const existing = async () => {
    const { rows } = await tx.query<CommentRow>(`SELECT ${COLUMNS} FROM job_comments WHERE author_client_id = $1 AND client_comment_id = $2`, [p.clientId, clientCommentId]);
    const row = rows[0];
    if (row && row.job_id !== jobId) throw conflict('client_comment_id_reused', 'This clientCommentId was already used for a note on another job');
    return row;
  };
  if (clientCommentId) {
    const row = await existing();
    if (row) return { comment: row, created: false };
  }

  const attachmentIds = [...new Set(input.attachmentIds ?? [])];
  if (attachmentIds.length) {
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM attachments WHERE id = ANY($1) AND job_id = $2 AND status <> 'deleted'`,
      [attachmentIds, jobId],
    );
    if (rows[0]!.n !== attachmentIds.length) throw unprocessable('invalid_attachment', 'Every attachment must belong to this job');
  }

  const { rows } = await tx.query<CommentRow>(
    `INSERT INTO job_comments (id, job_id, author_client_id, author_name, author_role, body, visibility, attachment_ids, client_comment_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (author_client_id, client_comment_id) WHERE client_comment_id IS NOT NULL DO NOTHING
     RETURNING ${COLUMNS}`,
    [newId('cmt'), jobId, p.clientId, p.name, p.role, body, visibility, attachmentIds, clientCommentId],
  );
  if (!rows[0]) return { comment: (await existing())!, created: false }; // lost a race with the same id
  const comment = rows[0];
  await ev(ctx, tx, 'comment.added', comment);
  await alertFor(ctx, tx, job, comment);
  return { comment, created: true };
}

/** addComment in its own transaction. */
export const postComment = (ctx: Ctx, jobId: string, input: AddCommentInput) => withTx(ctx.db, (tx) => addComment(tx, ctx, jobId, input));

/** Authors may correct a note for 15 minutes. Earlier text is kept in edit_history. */
export async function editComment(ctx: Ctx, id: string, input: { body: string }): Promise<CommentRow> {
  return withTx(ctx.db, async (tx) => {
    const row = await loadVisible(tx, id, ctx.principal, true);
    if (row.author_client_id !== ctx.principal.clientId) throw forbidden('Only the author can edit a note');
    if (row.deleted_at) throw conflict('note_deleted', 'This note was deleted');
    const body = cleanBody(input.body);
    const { rows: [open] } = await tx.query<{ open: boolean }>(
      `SELECT now() <= $1::timestamptz + make_interval(mins => $2) AS open`, [row.created_at, EDIT_WINDOW_MINUTES]);
    if (!open!.open) throw new ApiError(403, 'edit_window_closed', `Notes can be edited for ${EDIT_WINDOW_MINUTES} minutes after posting`);
    if (body === row.body) return row;
    const { rows } = await tx.query<CommentRow>(
      `UPDATE job_comments SET body = $2, edited_at = now(),
         edit_history = edit_history || jsonb_build_array(jsonb_build_object('body', body, 'replacedAt', now()))
       WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, body],
    );
    await ev(ctx, tx, 'comment.edited', rows[0]!);
    return rows[0]!;
  });
}

/** Soft delete by the author or an admin. The thread shows "Note deleted"; the text stays in the database. */
export async function deleteComment(ctx: Ctx, id: string): Promise<CommentRow> {
  return withTx(ctx.db, async (tx) => {
    const row = await loadVisible(tx, id, ctx.principal, true);
    if (row.author_client_id !== ctx.principal.clientId && ctx.principal.role !== 'admin') throw forbidden('Only the author or an admin can delete a note');
    if (row.deleted_at) return row;
    const { rows } = await tx.query<CommentRow>(
      `UPDATE job_comments SET deleted_at = now(), deleted_by = $2 WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, ctx.principal.clientId],
    );
    await ev(ctx, tx, 'comment.deleted', rows[0]!);
    return rows[0]!;
  });
}
