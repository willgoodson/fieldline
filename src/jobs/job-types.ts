import { Ajv, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import type { Queryable } from '../db/pool.js';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors.js';
import { latestPublished } from '../workflow/repo.js';

// ajv-formats is CommonJS; its default export arrives wrapped under NodeNext.
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (a: Ajv) => Ajv;

export type Priority = 'emergency' | 'high' | 'normal' | 'low';

export interface JobTypeRow {
  key: string;
  name: string;
  description: string | null;
  workflow_key: string;
  custom_field_schema: Record<string, unknown>;
  default_priority: Priority;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

export function jobTypeView(t: JobTypeRow) {
  return {
    key: t.key,
    name: t.name,
    description: t.description,
    workflowKey: t.workflow_key,
    customFieldSchema: t.custom_field_schema,
    defaultPriority: t.default_priority,
    active: t.active,
    createdAt: t.created_at.toISOString(),
    updatedAt: t.updated_at.toISOString(),
  };
}

const ajv = addFormats(new Ajv({ allErrors: true, strict: false }));
const validators = new Map<string, ValidateFunction>();

function compileCustomSchema(schema: Record<string, unknown>): ValidateFunction {
  if (schema.type !== 'object') throw unprocessable('invalid_custom_field_schema', "customFieldSchema must have type 'object'");
  try {
    return ajv.compile(schema);
  } catch (err) {
    throw unprocessable('invalid_custom_field_schema', `customFieldSchema is not valid JSON Schema: ${(err as Error).message}`);
  }
}

/** Validates a job's custom data against its job type's schema (cached per schema revision). */
export function validateCustomData(t: JobTypeRow, data: Record<string, unknown>) {
  const cacheKey = `${t.key}@${t.updated_at.getTime()}`;
  let validate = validators.get(cacheKey);
  if (!validate) {
    validate = compileCustomSchema(t.custom_field_schema);
    validators.set(cacheKey, validate);
  }
  if (!validate(data)) {
    throw unprocessable('invalid_custom_data', 'customData does not match the job type schema', {
      problems: (validate.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message })),
    });
  }
}

export async function getJobType(q: Queryable, key: string): Promise<JobTypeRow> {
  const { rows } = await q.query<JobTypeRow>('SELECT * FROM job_types WHERE key = $1', [key]);
  if (!rows[0]) throw notFound(`Job type '${key}'`);
  return rows[0];
}

export async function listJobTypes(q: Queryable): Promise<JobTypeRow[]> {
  return (await q.query<JobTypeRow>('SELECT * FROM job_types ORDER BY key')).rows;
}

export interface JobTypeInput {
  key: string;
  name: string;
  description?: string;
  workflowKey: string;
  customFieldSchema?: Record<string, unknown>;
  defaultPriority?: Priority;
}

export async function createJobType(q: Queryable, input: JobTypeInput): Promise<JobTypeRow> {
  const schema = input.customFieldSchema ?? { type: 'object' };
  compileCustomSchema(schema);
  if (!(await latestPublished(q, input.workflowKey))) {
    throw badRequest('workflow_not_published', `workflow '${input.workflowKey}' has no published version`);
  }
  try {
    const { rows } = await q.query<JobTypeRow>(
      `INSERT INTO job_types (key, name, description, workflow_key, custom_field_schema, default_priority)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [input.key, input.name, input.description ?? null, input.workflowKey, schema, input.defaultPriority ?? 'normal'],
    );
    return rows[0]!;
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw conflict('already_exists', `job type '${input.key}' already exists`);
    throw err;
  }
}

export async function updateJobType(
  q: Queryable,
  key: string,
  patch: Partial<Omit<JobTypeInput, 'key'>> & { active?: boolean },
): Promise<JobTypeRow> {
  if (patch.customFieldSchema) compileCustomSchema(patch.customFieldSchema);
  if (patch.workflowKey && !(await latestPublished(q, patch.workflowKey))) {
    throw badRequest('workflow_not_published', `workflow '${patch.workflowKey}' has no published version`);
  }
  const { rows } = await q.query<JobTypeRow>(
    `UPDATE job_types SET
       name = COALESCE($2, name), description = COALESCE($3, description), workflow_key = COALESCE($4, workflow_key),
       custom_field_schema = COALESCE($5, custom_field_schema), default_priority = COALESCE($6, default_priority),
       active = COALESCE($7, active), updated_at = now()
     WHERE key = $1 RETURNING *`,
    [key, patch.name ?? null, patch.description ?? null, patch.workflowKey ?? null, patch.customFieldSchema ?? null, patch.defaultPriority ?? null, patch.active ?? null],
  );
  if (!rows[0]) throw notFound(`Job type '${key}'`);
  return rows[0];
}

/**
 * Delete a job type nobody has used. Once a job exists with this type, switch it off instead (PATCH active=false),
 * so the job's history still makes sense. A type that a published workflow names (child jobs, child-job guards) can't go either.
 */
export async function deleteJobType(q: Queryable, key: string): Promise<void> {
  await getJobType(q, key);
  const { rows: [use] } = await q.query<{ jobs: number; workflows: string[] }>(
    `SELECT (SELECT count(*)::int FROM jobs WHERE job_type = $1) AS jobs,
            COALESCE((SELECT array_agg(DISTINCT key ORDER BY key) FROM workflows
                      WHERE status <> 'retired'
                        AND (jsonb_path_exists(definition, '$.**.jobType ? (@ == $k)', jsonb_build_object('k', $1::text))
                          OR jsonb_path_exists(definition, '$.**.jobTypes[*] ? (@ == $k)', jsonb_build_object('k', $1::text)))), '{}') AS workflows`,
    [key],
  );
  if (use!.jobs) throw conflict('job_type_in_use', `${use!.jobs} job(s) use '${key}'. Switch it off instead, so their history stays intact.`, { jobs: use!.jobs });
  if (use!.workflows.length) throw conflict('job_type_in_use', `workflow(s) ${use!.workflows.join(', ')} create or check '${key}' jobs. Change those first.`, { workflows: use!.workflows });
  await q.query('DELETE FROM job_types WHERE key = $1', [key]);
}
