import { withTx, type Queryable, type Tx } from '../db/pool.js';
import { actorOf, orgScope, type Principal } from '../auth/principal.js';
import { emitEvent } from '../events/emit.js';
import { newId } from '../lib/ids.js';
import { badRequest, conflict, forbidden, notFound, preconditionFailed, unprocessable } from '../lib/errors.js';
import { fetchJob } from '../jobs/repo.js';
import type { Ctx } from '../jobs/service.js';

/**
 * Time & materials: labor hours, material used, equipment time and unit work
 * recorded against jobs. Field crews and contractors submit; leads, dispatch or
 * an integration approve or reject. Approved entries are locked and feed billing
 * and contractor pay through GET /usage.
 */

export type UsageKind = 'labor' | 'material' | 'equipment' | 'unit';
export type UsageStatus = 'submitted' | 'approved' | 'rejected' | 'deleted';

const REVIEWERS = new Set(['admin', 'dispatcher', 'department_lead', 'service']);

export interface CodeRow {
  code: string;
  kind: UsageKind;
  name: string;
  unit: string;
  active: boolean;
  external_ref: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

export interface UsageRow {
  id: string;
  job_id: string;
  org_id: string;
  crew_id: string | null;
  code: string;
  kind: UsageKind;
  unit: string;
  quantity: string;
  work_date: string;
  worker: string | null;
  notes: string | null;
  status: UsageStatus;
  stage: string;
  submitted_by: string;
  submitted_at: Date;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  client_entry_id: string | null;
  version: number;
  updated_at: Date;
}

export const codeView = (c: CodeRow) => ({
  code: c.code,
  kind: c.kind,
  name: c.name,
  unit: c.unit,
  active: c.active,
  externalRef: c.external_ref,
  updatedAt: c.updated_at.toISOString(),
});

export const usageView = (u: UsageRow) => ({
  id: u.id,
  jobId: u.job_id,
  orgId: u.org_id,
  crewId: u.crew_id,
  code: u.code,
  kind: u.kind,
  unit: u.unit,
  quantity: Number(u.quantity),
  workDate: u.work_date,
  worker: u.worker,
  notes: u.notes,
  status: u.status,
  stage: u.stage,
  submittedBy: u.submitted_by,
  submittedAt: u.submitted_at.toISOString(),
  reviewedBy: u.reviewed_by,
  reviewedAt: u.reviewed_at?.toISOString() ?? null,
  reviewNote: u.review_note,
  clientEntryId: u.client_entry_id,
  version: u.version,
  updatedAt: u.updated_at.toISOString(),
});

// `work_date` as text keeps it a plain calendar date (no timezone shifts).
const USAGE_SELECT = `SELECT id, job_id, org_id, crew_id, code, kind, unit, quantity::text AS quantity, work_date::text AS work_date, worker, notes,
  status, stage, submitted_by, submitted_at, reviewed_by, reviewed_at, review_note, client_entry_id, version, updated_at FROM usage_entries`;

// ---------------------------------------------------------------------------
// Codes
// ---------------------------------------------------------------------------

export async function listCodes(q: Queryable, f: { kind?: string; active?: boolean } = {}) {
  const { rows } = await q.query<CodeRow>(
    `SELECT * FROM usage_codes WHERE ($1::text IS NULL OR kind = $1) AND ($2::boolean IS NULL OR active = $2) ORDER BY kind, code`,
    [f.kind ?? null, f.active ?? null],
  );
  return rows;
}

export async function upsertCode(q: Queryable, code: string, input: { kind: UsageKind; name: string; unit: string; active?: boolean; externalRef?: Record<string, unknown> | null }) {
  const { rows: existing } = await q.query<CodeRow>('SELECT * FROM usage_codes WHERE code = $1', [code]);
  const prev = existing[0];
  if (prev && (prev.kind !== input.kind || prev.unit !== input.unit)) {
    const { rowCount } = await q.query(`SELECT 1 FROM usage_entries WHERE code = $1 AND status <> 'deleted' LIMIT 1`, [code]);
    if (rowCount) throw conflict('code_in_use', `'${code}' already has entries; its kind and unit cannot change (create a new code instead)`);
  }
  const { rows } = await q.query<CodeRow>(
    `INSERT INTO usage_codes (code, kind, name, unit, active, external_ref) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (code) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name, unit = EXCLUDED.unit,
       active = EXCLUDED.active, external_ref = EXCLUDED.external_ref, updated_at = now()
     RETURNING *`,
    [code, input.kind, input.name, input.unit, input.active ?? true, input.externalRef ?? null],
  );
  return { created: !prev, code: rows[0]! };
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

export interface RecordUsageInput {
  code: string;
  quantity: number;
  workDate: string;
  crewId?: string | null;
  worker?: string | null;
  notes?: string | null;
  clientEntryId?: string | null;
}

const ev = (ctx: Ctx, tx: Tx, type: string, u: UsageRow, extra: Record<string, unknown> = {}) =>
  emitEvent(tx, { type, jobId: u.job_id, actor: actorOf(ctx.principal), requestId: ctx.requestId, data: { usage: usageView(u), ...extra } });

function assertDate(d: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw badRequest('invalid_date', `workDate must be YYYY-MM-DD, got '${d}'`);
  if (Date.parse(`${d}T00:00:00Z`) > Date.now() + 2 * 86_400_000) throw unprocessable('future_work_date', 'workDate cannot be in the future');
}

async function activeCode(q: Queryable, code: string): Promise<CodeRow> {
  const { rows } = await q.query<CodeRow>('SELECT * FROM usage_codes WHERE code = $1', [code]);
  if (!rows[0]) throw unprocessable('unknown_code', `no usage code '${code}'`);
  if (!rows[0].active) throw unprocessable('code_inactive', `usage code '${code}' is no longer active`);
  return rows[0];
}

/** Which org's books an entry lands on: the crew's, the contractor's own, the job's, or the internal org. */
async function resolveOrg(tx: Tx, p: Principal, job: { assigned_org_id: string | null }, crewId: string | null): Promise<string> {
  if (crewId) {
    const { rows } = await tx.query<{ org_id: string }>('SELECT org_id FROM crews WHERE id = $1', [crewId]);
    if (!rows[0]) throw unprocessable('unknown_crew', 'crew not found');
    if (orgScope(p) && rows[0].org_id !== orgScope(p)) throw forbidden('that crew belongs to another organization');
    return rows[0].org_id;
  }
  if (p.orgId) return p.orgId;
  if (job.assigned_org_id) return job.assigned_org_id;
  const { rows } = await tx.query<{ id: string }>(`SELECT id FROM orgs WHERE kind = 'internal' ORDER BY created_at LIMIT 1`);
  if (!rows[0]) throw unprocessable('org_required', 'no organization to book this entry to');
  return rows[0].id;
}

async function lockEntry(tx: Tx, id: string, p: Principal): Promise<UsageRow> {
  const { rows } = await tx.query<UsageRow>(`${USAGE_SELECT} WHERE id = $1 FOR UPDATE`, [id]);
  const u = rows[0];
  if (!u || u.status === 'deleted') throw notFound('Usage entry');
  await fetchJob(tx, u.job_id, p);
  const org = orgScope(p);
  if (org && u.org_id !== org) throw notFound('Usage entry');
  return u;
}

async function getEntryTx(q: Queryable, id: string): Promise<UsageRow> {
  const { rows } = await q.query<UsageRow>(`${USAGE_SELECT} WHERE id = $1`, [id]);
  return rows[0]!;
}

export async function recordUsage(ctx: Ctx, jobId: string, input: RecordUsageInput): Promise<{ created: boolean; entry: UsageRow }> {
  const p = ctx.principal;
  if (p.role === 'read_only') throw forbidden('read-only clients cannot record usage');
  assertDate(input.workDate);
  return withTx(ctx.db, async (tx) => {
    if (input.clientEntryId) {
      const { rows } = await tx.query<UsageRow>(`${USAGE_SELECT} WHERE submitted_by = $1 AND client_entry_id = $2`, [p.clientId, input.clientEntryId]);
      if (rows[0]) return { created: false, entry: rows[0] };
    }
    const job = await fetchJob(tx, jobId, p);
    if (job.stage_category === 'cancelled') throw conflict('job_closed', 'job is cancelled');
    const code = await activeCode(tx, input.code);
    const orgId = await resolveOrg(tx, p, job, input.crewId ?? null);
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO usage_entries (id, job_id, org_id, crew_id, code, kind, unit, quantity, work_date, worker, notes, status, stage, submitted_by, client_entry_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'submitted', $12, $13, $14) RETURNING id`,
      [newId('use'), jobId, orgId, input.crewId ?? null, code.code, code.kind, code.unit, input.quantity, input.workDate,
        input.worker ?? null, input.notes ?? null, job.stage, p.clientId, input.clientEntryId ?? null],
    );
    const entry = await getEntryTx(tx, rows[0]!.id);
    await ev(ctx, tx, 'usage.recorded', entry);
    return { created: true, entry };
  });
}

export interface UpdateUsageInput {
  code?: string;
  quantity?: number;
  workDate?: string;
  crewId?: string | null;
  worker?: string | null;
  notes?: string | null;
}

export async function updateUsage(ctx: Ctx, id: string, patch: UpdateUsageInput, expectedVersion?: number): Promise<UsageRow> {
  const p = ctx.principal;
  return withTx(ctx.db, async (tx) => {
    const u = await lockEntry(tx, id, p);
    if (expectedVersion !== undefined && expectedVersion !== u.version) {
      throw preconditionFailed(`entry is at version ${u.version}, request expected ${expectedVersion}`, { currentVersion: u.version });
    }
    if (u.submitted_by !== p.clientId && !REVIEWERS.has(p.role)) throw forbidden('only the submitter or a reviewer can change this entry');
    if (u.status === 'approved') throw conflict('usage_locked', 'approved entries are locked; ask a reviewer to reject it first');
    const code = patch.code ? await activeCode(tx, patch.code) : null;
    if (patch.workDate) assertDate(patch.workDate);
    const job = await fetchJob(tx, u.job_id);
    const orgId = patch.crewId !== undefined ? await resolveOrg(tx, p, job, patch.crewId) : u.org_id;
    await tx.query(
      `UPDATE usage_entries SET code = $2, kind = $3, unit = $4, quantity = $5, work_date = $6, crew_id = $7, org_id = $8,
              worker = $9, notes = $10, status = 'submitted', reviewed_by = NULL, reviewed_at = NULL,
              review_note = NULL,
              version = version + 1, updated_at = now()
       WHERE id = $1`,
      [id, code?.code ?? u.code, code?.kind ?? u.kind, code?.unit ?? u.unit, patch.quantity ?? u.quantity, patch.workDate ?? u.work_date,
        patch.crewId !== undefined ? patch.crewId : u.crew_id, orgId,
        patch.worker !== undefined ? patch.worker : u.worker, patch.notes !== undefined ? patch.notes : u.notes],
    );
    const updated = await getEntryTx(tx, id);
    await ev(ctx, tx, 'usage.updated', updated, { resubmitted: u.status === 'rejected' });
    return updated;
  });
}

export async function deleteUsage(ctx: Ctx, id: string): Promise<void> {
  const p = ctx.principal;
  await withTx(ctx.db, async (tx) => {
    const u = await lockEntry(tx, id, p);
    if (u.submitted_by !== p.clientId && !REVIEWERS.has(p.role)) throw forbidden('only the submitter or a reviewer can delete this entry');
    if (u.status === 'approved') throw conflict('usage_locked', 'approved entries cannot be deleted');
    await tx.query(`UPDATE usage_entries SET status = 'deleted', version = version + 1, updated_at = now() WHERE id = $1`, [id]);
    await ev(ctx, tx, 'usage.deleted', await getEntryTx(tx, id));
  });
}

export interface ReviewInput {
  decision: 'approve' | 'reject';
  note?: string | null;
}

async function reviewTx(ctx: Ctx, tx: Tx, id: string, input: ReviewInput, expectedVersion?: number): Promise<UsageRow> {
  const p = ctx.principal;
  if (!REVIEWERS.has(p.role)) throw forbidden(`role '${p.role}' cannot review time & materials`);
  const u = await lockEntry(tx, id, p);
  if (expectedVersion !== undefined && expectedVersion !== u.version) {
    throw preconditionFailed(`entry is at version ${u.version}, request expected ${expectedVersion}`, { currentVersion: u.version });
  }
  if (u.submitted_by === p.clientId && p.role !== 'admin') throw forbidden('you cannot review your own entry');
  if (input.decision === 'reject' && !input.note?.trim()) throw unprocessable('note_required', 'say why the entry is rejected so it can be fixed');
  const status = input.decision === 'approve' ? 'approved' : 'rejected';
  if (u.status === status) return u; // repeat of the same decision
  if (u.status === 'approved') throw conflict('usage_locked', 'entry is already approved');
  await tx.query(
    `UPDATE usage_entries SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, version = version + 1, updated_at = now() WHERE id = $1`,
    [id, status, p.clientId, input.note ?? null],
  );
  const reviewed = await getEntryTx(tx, id);
  await ev(ctx, tx, status === 'approved' ? 'usage.approved' : 'usage.rejected', reviewed);
  return reviewed;
}

export function reviewUsage(ctx: Ctx, id: string, input: ReviewInput, expectedVersion?: number) {
  return withTx(ctx.db, (tx) => reviewTx(ctx, tx, id, input, expectedVersion));
}

/** Reviews many entries; each succeeds or fails on its own. */
export async function reviewMany(ctx: Ctx, ids: string[], input: ReviewInput) {
  const results = [];
  for (const id of ids) {
    try {
      results.push({ id, ok: true as const, entry: await withTx(ctx.db, (tx) => reviewTx(ctx, tx, id, input)) });
    } catch (err) {
      const e = err as { status?: number; code?: string; message: string };
      if (!e.status) throw err;
      results.push({ id, ok: false as const, error: { status: e.status, code: e.code ?? 'error', detail: e.message } });
    }
  }
  return results;
}

export async function getUsage(q: Queryable, id: string, p: Principal): Promise<UsageRow> {
  const u = await getEntryTx(q, id);
  if (!u || u.status === 'deleted') throw notFound('Usage entry');
  await fetchJob(q, u.job_id, p);
  if (orgScope(p) && u.org_id !== orgScope(p)) throw notFound('Usage entry');
  return u;
}

export async function listJobUsage(q: Queryable, jobId: string, p: Principal, includeDeleted = false) {
  await fetchJob(q, jobId, p);
  const org = orgScope(p);
  const { rows } = await q.query<UsageRow>(
    `${USAGE_SELECT} WHERE job_id = $1 AND ($2 OR status <> 'deleted') AND ($3::text IS NULL OR org_id = $3) ORDER BY work_date, id`,
    [jobId, includeDeleted, org],
  );
  return rows;
}

export interface UsageQuery {
  status?: string;
  orgId?: string;
  jobId?: string;
  code?: string;
  kind?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
  /** A client id, or `me`. */
  submittedBy?: string;
  /** `oldest` (default, for exports) or `newest` (for people reading their own list). */
  order?: 'oldest' | 'newest';
}

/** Export across jobs, oldest first, cursor-paged by id. Contractors only ever see their org's entries. */
export async function listUsage(q: Queryable, p: Principal, f: UsageQuery) {
  const org = orgScope(p);
  if (org && f.orgId && f.orgId !== org) return { items: [], nextCursor: null };
  const limit = Math.min(f.limit ?? 200, 1000);
  const statuses = f.status ? f.status.split(',').map((s) => s.trim()) : ['submitted', 'approved', 'rejected'];
  const submittedBy = f.submittedBy === 'me' ? p.clientId : f.submittedBy ?? null;
  // In-house technicians see their own entries and their crews', not the whole company's.
  const techOnly = p.role === 'technician' ? p.clientId : null;
  const newest = f.order === 'newest';
  const { rows } = await q.query<UsageRow & { job_number: string }>(
    `SELECT u.*, j.number AS job_number FROM (${USAGE_SELECT}) u JOIN jobs j ON j.id = u.job_id
     WHERE u.status = ANY($1) AND ($2::text IS NULL OR u.org_id = $2) AND ($3::text IS NULL OR u.job_id = $3)
       AND ($4::text IS NULL OR u.code = $4) AND ($5::text IS NULL OR u.kind = $5)
       AND ($6::date IS NULL OR u.work_date::date >= $6) AND ($7::date IS NULL OR u.work_date::date <= $7)
       AND ($8::text IS NULL OR (CASE WHEN $11 THEN u.id < $8 ELSE u.id > $8 END))
       AND ($10::text IS NULL OR u.submitted_by = $10)
       AND ($12::text IS NULL OR u.submitted_by = $12 OR u.crew_id IN (SELECT crew_id FROM crew_members WHERE client_id = $12))
     ORDER BY CASE WHEN $11 THEN NULL ELSE u.id END ASC, u.id DESC LIMIT $9`,
    [statuses, org ?? f.orgId ?? null, f.jobId ?? null, f.code ?? null, f.kind ?? null, f.from ?? null, f.to ?? null, f.cursor ?? null, limit + 1, submittedBy, newest, techOnly],
  );
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => ({ ...usageView(r), jobNumber: r.job_number })),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}
