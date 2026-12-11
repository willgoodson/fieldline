import type { Queryable } from '../db/pool.js';
import type { Principal } from '../auth/principal.js';
import { orgScope } from '../auth/principal.js';
import { badRequest, notFound } from '../lib/errors.js';
import type { StageCategory } from '../workflow/definition.js';
import type { Priority } from './job-types.js';

export interface ExternalRef {
  system: string;
  externalId: string;
  snapshot: unknown;
  syncedAt: string;
}

export interface JobRow {
  id: string;
  number: string;
  job_type: string;
  workflow_id: string;
  workflow_key: string;
  workflow_version: number;
  stage: string;
  stage_name: string;
  stage_category: StageCategory;
  department: string | null;
  stage_entered_at: Date;
  sla_due_at: Date | null;
  title: string;
  description: string | null;
  priority: Priority;
  location_json: Record<string, unknown> | null;
  address: Record<string, unknown> | null;
  parent_id: string | null;
  assigned_org_id: string | null;
  custom_data: Record<string, unknown>;
  version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  external_refs: ExternalRef[];
  open_hold_types: string[];
}

export const JOB_SELECT = `
  SELECT j.id, j.number, j.job_type, j.workflow_id, w.key AS workflow_key, w.version AS workflow_version,
         j.stage, COALESCE((SELECT s->>'name' FROM jsonb_array_elements(w.definition->'stages') s WHERE s->>'key' = j.stage), j.stage) AS stage_name,
         j.stage_category, j.department, j.stage_entered_at, j.sla_due_at, j.title, j.description, j.priority,
         ST_AsGeoJSON(j.location)::jsonb AS location_json, j.address, j.parent_id, j.assigned_org_id, j.custom_data,
         j.version, j.created_by, j.created_at, j.updated_at, j.closed_at,
         COALESCE((SELECT json_agg(json_build_object('system', r.system, 'externalId', r.external_id, 'snapshot', r.snapshot,
                                                     'syncedAt', to_char(r.synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                                   ORDER BY r.system, r.external_id)
                   FROM job_external_refs r WHERE r.job_id = j.id), '[]'::json) AS external_refs,
         COALESCE((SELECT array_agg(h.type ORDER BY h.created_at) FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL), '{}') AS open_hold_types
  FROM jobs j JOIN workflows w ON w.id = j.workflow_id`;

export function jobView(r: JobRow) {
  return {
    id: r.id,
    number: r.number,
    jobType: r.job_type,
    workflow: { key: r.workflow_key, version: r.workflow_version },
    stage: {
      key: r.stage,
      name: r.stage_name,
      category: r.stage_category,
      department: r.department,
      enteredAt: r.stage_entered_at.toISOString(),
      slaDueAt: r.sla_due_at?.toISOString() ?? null,
    },
    title: r.title,
    description: r.description,
    priority: r.priority,
    location: r.location_json,
    address: r.address,
    parentId: r.parent_id,
    assignedOrgId: r.assigned_org_id,
    customData: r.custom_data,
    externalRefs: r.external_refs,
    onHold: r.open_hold_types.length > 0,
    openHoldTypes: r.open_hold_types,
    version: r.version,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    closedAt: r.closed_at?.toISOString() ?? null,
  };
}
export type JobView = ReturnType<typeof jobView>;

/** Loads a job; contractors get 404 for jobs outside their org (no existence leak). */
export async function fetchJob(q: Queryable, id: string, principal?: Principal): Promise<JobRow> {
  const { rows } = await q.query<JobRow>(`${JOB_SELECT} WHERE j.id = $1`, [id]);
  const row = rows[0];
  const org = principal ? orgScope(principal) : null;
  if (!row || (org && row.assigned_org_id !== org)) throw notFound('Job');
  return row;
}

export async function fetchJobsByIds(q: Queryable, ids: string[]): Promise<JobRow[]> {
  const { rows } = await q.query<JobRow>(`${JOB_SELECT} WHERE j.id = ANY($1) ORDER BY j.id`, [ids]);
  return rows;
}

export async function findJobIdByExternalRef(q: Queryable, system: string, externalId: string): Promise<string | null> {
  const { rows } = await q.query<{ job_id: string }>(
    'SELECT job_id FROM job_external_refs WHERE system = $1 AND external_id = $2',
    [system, externalId],
  );
  return rows[0]?.job_id ?? null;
}

export interface JobFilters {
  jobType?: string;
  stage?: string;
  category?: string;
  department?: string;
  priority?: string;
  assignedOrgId?: string;
  parentId?: string;
  externalRef?: string;
  onHold?: boolean;
  /** true: has a non-cancelled crew booking; false: needs scheduling. */
  hasAssignment?: boolean;
  /** Case-insensitive match on job number or title. */
  q?: string;
  createdAfter?: string;
  createdBefore?: string;
  updatedAfter?: string;
  bbox?: string;
  near?: string;
  customData?: string;
  limit?: number;
  cursor?: string;
}

const csv = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);

function numbers(v: string, n: number, name: string): number[] {
  const parts = csv(v).map(Number);
  if (parts.length !== n || parts.some((x) => !Number.isFinite(x))) throw badRequest('invalid_filter', `${name} needs ${n} comma-separated numbers`);
  return parts;
}

/** Filtered, cursor-paginated job listing, newest first. */
export async function listJobs(q: Queryable, f: JobFilters, principal: Principal) {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: (p: string) => string, value: unknown) => {
    params.push(value);
    where.push(sql(`$${params.length}`));
  };

  const org = orgScope(principal);
  if (org) add((p) => `j.assigned_org_id = ${p}`, org);
  if (f.jobType) add((p) => `j.job_type = ANY(${p})`, csv(f.jobType));
  if (f.stage) add((p) => `j.stage = ANY(${p})`, csv(f.stage));
  if (f.category) add((p) => `j.stage_category = ANY(${p})`, csv(f.category));
  if (f.department) add((p) => `j.department = ANY(${p})`, csv(f.department));
  if (f.priority) add((p) => `j.priority = ANY(${p})`, csv(f.priority));
  if (f.assignedOrgId) add((p) => `j.assigned_org_id = ${p}`, f.assignedOrgId);
  if (f.parentId) add((p) => `j.parent_id = ${p}`, f.parentId);
  if (f.createdAfter) add((p) => `j.created_at >= ${p}`, f.createdAfter);
  if (f.createdBefore) add((p) => `j.created_at < ${p}`, f.createdBefore);
  if (f.updatedAfter) add((p) => `j.updated_at >= ${p}`, f.updatedAfter);
  if (f.onHold !== undefined) {
    where.push(`${f.onHold ? '' : 'NOT '}EXISTS (SELECT 1 FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL)`);
  }
  if (f.hasAssignment !== undefined) {
    // A live booking: one still to come or under way. A completed visit doesn't count (e.g. QA sent the work back).
    where.push(`${f.hasAssignment ? '' : 'NOT '}EXISTS (SELECT 1 FROM assignments a WHERE a.job_id = j.id AND a.status IN ('scheduled', 'en_route', 'on_site'))`);
  }
  if (f.q) add((p) => `(j.number ILIKE ${p} OR j.title ILIKE ${p})`, `%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
  if (f.externalRef) {
    const i = f.externalRef.indexOf(':');
    if (i < 1) throw badRequest('invalid_filter', 'externalRef must be system:externalId');
    params.push(f.externalRef.slice(0, i), f.externalRef.slice(i + 1));
    where.push(`EXISTS (SELECT 1 FROM job_external_refs r WHERE r.job_id = j.id AND r.system = $${params.length - 1} AND r.external_id = $${params.length})`);
  }
  if (f.bbox) {
    const [minLon, minLat, maxLon, maxLat] = numbers(f.bbox, 4, 'bbox');
    params.push(minLon, minLat, maxLon, maxLat);
    const n = params.length;
    where.push(`j.location && ST_MakeEnvelope($${n - 3}, $${n - 2}, $${n - 1}, $${n}, 4326)`);
  }
  if (f.near) {
    const [lon, lat, radius] = numbers(f.near, 3, 'near (lon,lat,radiusMeters)');
    params.push(lon, lat, radius);
    const n = params.length;
    where.push(`ST_DWithin(j.location::geography, ST_SetSRID(ST_MakePoint($${n - 2}, $${n - 1}), 4326)::geography, $${n})`);
  }
  if (f.customData) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(f.customData);
    } catch {
      throw badRequest('invalid_filter', 'customData must be a JSON object');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw badRequest('invalid_filter', 'customData must be a JSON object');
    add((p) => `j.custom_data @> ${p}`, parsed);
  }
  if (f.cursor) add((p) => `j.id < ${p}`, Buffer.from(f.cursor, 'base64url').toString('utf8'));

  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  params.push(limit + 1);
  const sql = `${JOB_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY j.id DESC LIMIT $${params.length}`;
  const { rows } = await q.query<JobRow>(sql, params);
  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? Buffer.from(page[page.length - 1]!.id, 'utf8').toString('base64url') : null;
  return { items: page.map(jobView), nextCursor };
}

export interface TaskRow {
  id: string;
  job_id: string;
  department: string;
  title: string;
  description: string | null;
  status: 'open' | 'in_progress' | 'done' | 'cancelled';
  assignee: string | null;
  due_at: Date | null;
  stage: string | null;
  created_by: string;
  version: number;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export function taskView(t: TaskRow) {
  return {
    id: t.id,
    jobId: t.job_id,
    department: t.department,
    title: t.title,
    description: t.description,
    status: t.status,
    assignee: t.assignee,
    dueAt: t.due_at?.toISOString() ?? null,
    stage: t.stage,
    createdBy: t.created_by,
    version: t.version,
    createdAt: t.created_at.toISOString(),
    updatedAt: t.updated_at.toISOString(),
    completedAt: t.completed_at?.toISOString() ?? null,
  };
}

export interface HoldRow {
  id: string;
  job_id: string;
  type: string;
  reason: string | null;
  owner_department: string | null;
  expected_clear_at: Date | null;
  created_by: string;
  created_at: Date;
  cleared_at: Date | null;
  cleared_by: string | null;
  clear_note: string | null;
}

export function holdView(h: HoldRow) {
  return {
    id: h.id,
    jobId: h.job_id,
    type: h.type,
    reason: h.reason,
    ownerDepartment: h.owner_department,
    expectedClearAt: h.expected_clear_at?.toISOString() ?? null,
    createdBy: h.created_by,
    createdAt: h.created_at.toISOString(),
    clearedAt: h.cleared_at?.toISOString() ?? null,
    clearedBy: h.cleared_by,
    clearNote: h.clear_note,
    open: h.cleared_at === null,
  };
}

export async function listTasks(q: Queryable, jobId: string): Promise<TaskRow[]> {
  return (await q.query<TaskRow>('SELECT * FROM tasks WHERE job_id = $1 ORDER BY created_at, id', [jobId])).rows;
}

export async function listHolds(q: Queryable, jobId: string, openOnly = false): Promise<HoldRow[]> {
  return (
    await q.query<HoldRow>(
      `SELECT * FROM holds WHERE job_id = $1 ${openOnly ? 'AND cleared_at IS NULL' : ''} ORDER BY created_at, id`,
      [jobId],
    )
  ).rows;
}
