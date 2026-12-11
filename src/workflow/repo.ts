import type { Queryable, Tx } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors.js';
import { validateDefinition, type WorkflowDefinition } from './definition.js';
import { emitEvent, type Actor } from '../events/emit.js';

export interface WorkflowRow {
  id: string;
  key: string;
  version: number;
  name: string;
  status: 'draft' | 'published' | 'retired';
  definition: WorkflowDefinition;
  created_at: Date;
  published_at: Date | null;
}

export function workflowView(w: WorkflowRow) {
  return {
    id: w.id,
    key: w.key,
    version: w.version,
    name: w.name,
    status: w.status,
    definition: w.definition,
    createdAt: w.created_at.toISOString(),
    publishedAt: w.published_at?.toISOString() ?? null,
  };
}

// Published versions are immutable, so they can be cached forever by id.
const publishedCache = new Map<string, WorkflowRow>();

export async function getWorkflowById(q: Queryable, id: string): Promise<WorkflowRow> {
  const cached = publishedCache.get(id);
  if (cached) return cached;
  const { rows } = await q.query<WorkflowRow>('SELECT * FROM workflows WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw notFound('Workflow');
  if (row.status !== 'draft') publishedCache.set(id, row);
  return row;
}

export async function latestPublished(q: Queryable, key: string): Promise<WorkflowRow | null> {
  const { rows } = await q.query<WorkflowRow>(
    `SELECT * FROM workflows WHERE key = $1 AND status = 'published' ORDER BY version DESC LIMIT 1`,
    [key],
  );
  return rows[0] ?? null;
}

export async function getVersion(q: Queryable, key: string, version: number): Promise<WorkflowRow | null> {
  const { rows } = await q.query<WorkflowRow>('SELECT * FROM workflows WHERE key = $1 AND version = $2', [key, version]);
  return rows[0] ?? null;
}

export async function getDraft(q: Queryable, key: string): Promise<WorkflowRow | null> {
  const { rows } = await q.query<WorkflowRow>(`SELECT * FROM workflows WHERE key = $1 AND status = 'draft'`, [key]);
  return rows[0] ?? null;
}

export async function listWorkflows(q: Queryable) {
  const { rows } = await q.query<{ key: string; name: string; versions: { version: number; status: string; publishedAt: string | null }[] }>(
    `SELECT key, (array_agg(name ORDER BY version DESC))[1] AS name,
            json_agg(json_build_object('version', version, 'status', status, 'publishedAt', published_at) ORDER BY version) AS versions
     FROM workflows GROUP BY key ORDER BY key`,
  );
  return rows;
}

export async function knownJobTypes(q: Queryable): Promise<Set<string>> {
  const { rows } = await q.query<{ key: string }>('SELECT key FROM job_types');
  return new Set(rows.map((r) => r.key));
}

export async function knownDepartments(q: Queryable): Promise<Set<string>> {
  const { rows } = await q.query<{ key: string }>('SELECT key FROM departments');
  return new Set(rows.map((r) => r.key));
}

/** Creates or replaces the single editable draft for a workflow key. */
export async function saveDraft(tx: Tx, key: string, name: string, definition: unknown): Promise<WorkflowRow> {
  const problems = validateDefinition(definition, await knownDepartments(tx), await knownJobTypes(tx));
  if (problems.length) throw unprocessable('invalid_workflow', 'Workflow definition is invalid', { problems });
  // Serialize draft creation per key.
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`workflow:${key}`]);
  const existing = await getDraft(tx, key);
  if (existing) {
    const { rows } = await tx.query<WorkflowRow>(
      'UPDATE workflows SET name = $2, definition = $3 WHERE id = $1 RETURNING *',
      [existing.id, name, definition],
    );
    return rows[0]!;
  }
  const { rows: maxRows } = await tx.query<{ max: number | null }>('SELECT max(version) AS max FROM workflows WHERE key = $1', [key]);
  const version = (maxRows[0]?.max ?? 0) + 1;
  const { rows } = await tx.query<WorkflowRow>(
    `INSERT INTO workflows (id, key, version, name, status, definition) VALUES ($1, $2, $3, $4, 'draft', $5) RETURNING *`,
    [newId('wf'), key, version, name, definition],
  );
  return rows[0]!;
}

/** Publishes the draft. Existing jobs stay on the version they were created with. */
export async function publishDraft(tx: Tx, key: string, actor: Actor, requestId?: string): Promise<WorkflowRow> {
  const draft = await getDraft(tx, key);
  if (!draft) throw notFound(`Draft for workflow '${key}'`);
  const problems = validateDefinition(draft.definition, await knownDepartments(tx), await knownJobTypes(tx));
  if (problems.length) throw unprocessable('invalid_workflow', 'Workflow definition is invalid', { problems });
  const { rows } = await tx.query<WorkflowRow>(
    `UPDATE workflows SET status = 'published', published_at = now() WHERE id = $1 RETURNING *`,
    [draft.id],
  );
  const published = rows[0]!;
  await emitEvent(tx, {
    type: 'workflow.published',
    subject: `workflow:${key}`,
    actor,
    requestId,
    data: { workflow: { id: published.id, key, version: published.version, name: published.name } },
  });
  return published;
}

export function assertWorkflowKey(key: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(key)) throw badRequest('invalid_key', 'workflow key must match ^[a-z][a-z0-9_]*$');
}

export { conflict };

export async function discardDraft(tx: Tx, key: string): Promise<void> {
  const { rowCount } = await tx.query(`DELETE FROM workflows WHERE key = $1 AND status = 'draft'`, [key]);
  if (!rowCount) throw notFound(`Draft for workflow '${key}'`);
}

/** Open and active jobs per version and stage: what a migration would touch. */
export async function jobsByVersion(q: Queryable, key: string) {
  const { rows } = await q.query<{ version: number; stage: string; jobs: number }>(
    `SELECT w.version, j.stage, count(*)::int AS jobs FROM jobs j JOIN workflows w ON w.id = j.workflow_id
     WHERE w.key = $1 AND j.stage_category IN ('open', 'active') GROUP BY w.version, j.stage ORDER BY w.version, j.stage`,
    [key],
  );
  const versions = new Map<number, { version: number; openJobs: number; stages: Record<string, number> }>();
  for (const r of rows) {
    const v = versions.get(r.version) ?? { version: r.version, openJobs: 0, stages: {} };
    v.openJobs += r.jobs;
    v.stages[r.stage] = r.jobs;
    versions.set(r.version, v);
  }
  return [...versions.values()];
}
