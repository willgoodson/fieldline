import { withTx, type Db, type Queryable } from '../db/pool.js';
import { actorOf, type Principal } from '../auth/principal.js';
import { emitEvent } from '../events/emit.js';
import { newId } from '../lib/ids.js';
import { ApiError, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { isTerminal, type AttachmentKind } from '../workflow/definition.js';
import { fetchJob } from '../jobs/repo.js';
import { assertGeometry } from '../jobs/geojson.js';
import type { Ctx } from '../jobs/service.js';
import type { ObjectStore } from './storage.js';

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/** Field evidence formats: photos, documents, drawings, KML/KMZ, CAD, spreadsheets. */
const ALLOWED_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/tiff',
  'application/pdf', 'text/csv', 'text/plain',
  'application/vnd.google-earth.kml+xml', 'application/vnd.google-earth.kmz',
  'image/vnd.dxf', 'application/dxf', 'image/vnd.dwg', 'application/acad',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip',
]);

export interface AttachmentRow {
  id: string;
  job_id: string;
  kind: AttachmentKind;
  filename: string;
  content_type: string;
  size_bytes: number;
  storage_key: string;
  status: 'pending' | 'stored' | 'deleted';
  tags: string[];
  caption: string | null;
  location_json: Record<string, unknown> | null;
  captured_at: Date | null;
  stage: string;
  form_submission_id: string | null;
  uploaded_by: string;
  created_at: Date;
  stored_at: Date | null;
  deleted_at: Date | null;
  deleted_by: string | null;
}

export const attachmentView = (a: AttachmentRow) => ({
  id: a.id,
  jobId: a.job_id,
  kind: a.kind,
  filename: a.filename,
  contentType: a.content_type,
  sizeBytes: a.size_bytes,
  status: a.status,
  tags: a.tags,
  caption: a.caption,
  location: a.location_json,
  capturedAt: a.captured_at?.toISOString() ?? null,
  stage: a.stage,
  formSubmissionId: a.form_submission_id,
  uploadedBy: a.uploaded_by,
  createdAt: a.created_at.toISOString(),
  storedAt: a.stored_at?.toISOString() ?? null,
  deletedAt: a.deleted_at?.toISOString() ?? null,
});

const SELECT = `SELECT a.*, ST_AsGeoJSON(a.location)::jsonb AS location_json FROM attachments a`;

export function requireStore(store: ObjectStore | null): ObjectStore {
  if (!store) throw new ApiError(503, 'storage_unavailable', 'Attachment storage is not configured on this server');
  return store;
}

const safeName = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';

export interface NewAttachmentInput {
  kind: AttachmentKind;
  filename: string;
  contentType: string;
  sizeBytes: number;
  tags?: string[];
  caption?: string | null;
  location?: unknown;
  capturedAt?: string | null;
  formSubmissionId?: string | null;
}

/** Step 1 of an upload: records a pending attachment and returns a presigned PUT URL. */
export async function startUpload(ctx: Ctx, store: ObjectStore, jobId: string, input: NewAttachmentInput) {
  const contentType = input.contentType.toLowerCase().split(';')[0]!.trim();
  if (!ALLOWED_TYPES.has(contentType)) throw unprocessable('unsupported_content_type', `content type '${contentType}' is not accepted`);
  if (input.kind === 'photo' && !contentType.startsWith('image/')) throw unprocessable('unsupported_content_type', 'photos must be images');
  if (input.sizeBytes > MAX_ATTACHMENT_BYTES) throw unprocessable('too_large', `attachments are limited to ${MAX_ATTACHMENT_BYTES} bytes`);
  if (input.location != null) {
    assertGeometry(input.location);
    if ((input.location as { type: string }).type !== 'Point') throw unprocessable('invalid_location', 'attachment location must be a Point');
  }
  const job = await fetchJob(ctx.db, jobId, ctx.principal);
  if (isTerminal(job.stage_category)) throw conflict('job_closed', `job is ${job.stage_category}`);
  if (input.formSubmissionId) {
    const { rowCount } = await ctx.db.query('SELECT 1 FROM form_submissions WHERE id = $1 AND job_id = $2', [input.formSubmissionId, jobId]);
    if (!rowCount) throw unprocessable('invalid_reference', 'formSubmissionId does not belong to this job');
  }
  const id = newId('att');
  const key = `jobs/${jobId}/${id}/${safeName(input.filename)}`;
  await ctx.db.query(
    `INSERT INTO attachments (id, job_id, kind, filename, content_type, size_bytes, storage_key, status, tags, caption, location, captured_at, stage, form_submission_id, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9,
             CASE WHEN $10::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($10::text), 4326) END, $11, $12, $13, $14)`,
    [id, jobId, input.kind, input.filename, contentType, input.sizeBytes, key, input.tags ?? [], input.caption ?? null,
      input.location == null ? null : JSON.stringify(input.location), input.capturedAt ?? null, job.stage, input.formSubmissionId ?? null, ctx.principal.clientId],
  );
  const url = await store.presignPut(key, contentType);
  return {
    attachment: await getAttachment(ctx.db, id, ctx.principal),
    upload: {
      method: 'PUT' as const,
      url,
      headers: { 'content-type': contentType },
      expiresAt: new Date(Date.now() + store.presignSeconds * 1000).toISOString(),
    },
  };
}

/** Step 2: after the client PUTs the bytes, the server checks the object and marks it stored. */
export async function completeUpload(ctx: Ctx, store: ObjectStore, id: string): Promise<AttachmentRow> {
  const current = await getAttachment(ctx.db, id, ctx.principal);
  if (current.status === 'stored') return current; // idempotent
  if (current.status === 'deleted') throw conflict('attachment_deleted', 'attachment was deleted');
  if (current.uploaded_by !== ctx.principal.clientId && ctx.principal.role !== 'admin') throw forbidden('only the uploader can complete an upload');
  const head = await store.head(current.storage_key);
  if (!head) throw conflict('upload_missing', 'no uploaded bytes found; PUT the file to the upload URL first');
  if (head.size !== Number(current.size_bytes)) {
    await store.remove(current.storage_key);
    throw unprocessable('size_mismatch', `uploaded ${head.size} bytes but declared ${current.size_bytes}; upload again`);
  }
  return withTx(ctx.db, async (tx) => {
    const { rows } = await tx.query<{ status: string }>(
      `UPDATE attachments SET status = 'stored', stored_at = now() WHERE id = $1 AND status = 'pending' RETURNING status`,
      [id],
    );
    const stored = await getAttachment(tx, id, ctx.principal);
    if (rows.length) {
      await emitEvent(tx, { type: 'attachment.added', jobId: stored.job_id, actor: actorOf(ctx.principal), requestId: ctx.requestId, data: { attachment: attachmentView(stored) } });
    }
    return stored;
  });
}

export async function getAttachment(q: Queryable, id: string, p: Principal): Promise<AttachmentRow> {
  const { rows } = await q.query<AttachmentRow>(`${SELECT} WHERE a.id = $1`, [id]);
  if (!rows[0]) throw notFound('Attachment');
  await fetchJob(q, rows[0].job_id, p);
  return rows[0];
}

export async function listAttachments(q: Queryable, jobId: string, p: Principal, f: { kind?: string; tag?: string; includePending?: boolean; includeDeleted?: boolean }) {
  await fetchJob(q, jobId, p);
  const statuses = ['stored', ...(f.includePending ? ['pending'] : []), ...(f.includeDeleted ? ['deleted'] : [])];
  const { rows } = await q.query<AttachmentRow>(
    `${SELECT} WHERE a.job_id = $1 AND a.status = ANY($2) AND ($3::text IS NULL OR a.kind = $3) AND ($4::text IS NULL OR $4 = ANY(a.tags))
     ORDER BY a.created_at, a.id`,
    [jobId, statuses, f.kind ?? null, f.tag ?? null],
  );
  return rows;
}

/** Soft delete: the record and object are kept for audit; it no longer counts as evidence. */
export async function deleteAttachment(ctx: Ctx, id: string) {
  const a = await getAttachment(ctx.db, id, ctx.principal);
  const p = ctx.principal;
  if (a.uploaded_by !== p.clientId && !['admin', 'dispatcher', 'department_lead'].includes(p.role)) throw forbidden('only the uploader or a lead can delete an attachment');
  if (a.status === 'deleted') return;
  await withTx(ctx.db, async (tx) => {
    await tx.query(`UPDATE attachments SET status = 'deleted', deleted_at = now(), deleted_by = $2 WHERE id = $1`, [id, p.clientId]);
    await emitEvent(tx, { type: 'attachment.deleted', jobId: a.job_id, actor: actorOf(p), requestId: ctx.requestId, data: { attachmentId: id, kind: a.kind, filename: a.filename } });
  });
}

/** Removes uploads that were started but never completed. */
export async function purgeStalePending(db: Db, store: ObjectStore, olderThanHours = 24): Promise<number> {
  const { rows } = await db.query<{ id: string; storage_key: string }>(
    `DELETE FROM attachments WHERE status = 'pending' AND created_at < now() - make_interval(hours => $1) RETURNING id, storage_key`,
    [olderThanHours],
  );
  for (const r of rows) await store.remove(r.storage_key).catch(() => {});
  return rows.length;
}
