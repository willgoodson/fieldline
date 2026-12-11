import { Ajv, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import { withTx, type Queryable } from '../db/pool.js';
import { actorOf, type Principal } from '../auth/principal.js';
import { emitEvent } from '../events/emit.js';
import { newId } from '../lib/ids.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { isTerminal } from '../workflow/definition.js';
import { fetchJob } from '../jobs/repo.js';
import { assertGeometry } from '../jobs/geojson.js';
import type { Ctx } from '../jobs/service.js';

const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (a: Ajv) => Ajv;
const ajv = addFormats(new Ajv({ allErrors: true, strict: false }));
const validators = new Map<string, ValidateFunction>();

export interface TemplateRow {
  id: string;
  key: string;
  version: number;
  name: string;
  description: string | null;
  job_types: string[];
  schema: Record<string, unknown>;
  ui: Record<string, unknown>;
  active: boolean;
  created_by: string;
  created_at: Date;
}

export interface SubmissionRow {
  id: string;
  job_id: string;
  template_id: string;
  template_key: string;
  template_version: number;
  data: Record<string, unknown>;
  stage: string;
  location_json: Record<string, unknown> | null;
  captured_at: Date | null;
  submitted_by: string;
  submitted_at: Date;
  client_submission_id: string | null;
}

export const templateView = (t: TemplateRow) => ({
  id: t.id,
  key: t.key,
  version: t.version,
  name: t.name,
  description: t.description,
  jobTypes: t.job_types,
  schema: t.schema,
  ui: t.ui,
  active: t.active,
  createdAt: t.created_at.toISOString(),
});

export const submissionView = (s: SubmissionRow) => ({
  id: s.id,
  jobId: s.job_id,
  templateKey: s.template_key,
  templateVersion: s.template_version,
  data: s.data,
  stage: s.stage,
  location: s.location_json,
  capturedAt: s.captured_at?.toISOString() ?? null,
  submittedBy: s.submitted_by,
  submittedAt: s.submitted_at.toISOString(),
  clientSubmissionId: s.client_submission_id,
});

function compileSchema(schema: Record<string, unknown>): ValidateFunction {
  if (schema.type !== 'object') throw unprocessable('invalid_form_schema', "form schema must have type 'object'");
  try {
    return ajv.compile(schema);
  } catch (err) {
    throw unprocessable('invalid_form_schema', `form schema is not valid JSON Schema: ${(err as Error).message}`);
  }
}

/** Template versions are immutable, so their compiled validators are cached by id. */
function validatorFor(t: { id: string; schema: Record<string, unknown> }): ValidateFunction {
  let v = validators.get(t.id);
  if (!v) {
    v = compileSchema(t.schema);
    validators.set(t.id, v);
  }
  return v;
}

export interface TemplateInput {
  key: string;
  name: string;
  description?: string | null;
  jobTypes?: string[];
  schema: Record<string, unknown>;
  ui?: Record<string, unknown>;
}

/** Publishes the next immutable version of a form. Earlier submissions keep pointing at their version. */
export async function publishTemplate(ctx: Ctx, input: TemplateInput): Promise<TemplateRow> {
  compileSchema(input.schema); // fail fast on a bad schema
  return withTx(ctx.db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`form:${input.key}`]);
    if (input.jobTypes?.length) {
      const { rows } = await tx.query<{ key: string }>('SELECT key FROM job_types WHERE key = ANY($1)', [input.jobTypes]);
      const missing = input.jobTypes.filter((k) => !rows.some((r) => r.key === k));
      if (missing.length) throw unprocessable('unknown_job_type', `unknown job types: ${missing.join(', ')}`);
    }
    const { rows: max } = await tx.query<{ max: number | null }>('SELECT max(version) AS max FROM form_templates WHERE key = $1', [input.key]);
    const { rows } = await tx.query<TemplateRow>(
      `INSERT INTO form_templates (id, key, version, name, description, job_types, schema, ui, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [newId('frm'), input.key, (max[0]?.max ?? 0) + 1, input.name, input.description ?? null, input.jobTypes ?? [], input.schema, input.ui ?? {}, ctx.principal.clientId],
    );
    const t = rows[0]!;
    await emitEvent(tx, {
      type: 'form_template.published', subject: `form:${t.key}`, actor: actorOf(ctx.principal), requestId: ctx.requestId,
      data: { template: { id: t.id, key: t.key, version: t.version, name: t.name, jobTypes: t.job_types } },
    });
    return t;
  });
}

/** Latest version of every active form, optionally only those usable on a job type. */
export async function latestTemplates(q: Queryable, jobType?: string): Promise<TemplateRow[]> {
  const { rows } = await q.query<TemplateRow>(
    `SELECT DISTINCT ON (key) * FROM form_templates
     WHERE active AND ($1::text IS NULL OR cardinality(job_types) = 0 OR $1 = ANY(job_types))
     ORDER BY key, version DESC`,
    [jobType ?? null],
  );
  return rows;
}

export async function getTemplate(q: Queryable, key: string, version?: number): Promise<TemplateRow> {
  const { rows } = await q.query<TemplateRow>(
    `SELECT * FROM form_templates WHERE key = $1 AND ($2::int IS NULL OR version = $2) ORDER BY version DESC LIMIT 1`,
    [key, version ?? null],
  );
  if (!rows[0]) throw notFound(`Form '${key}'${version ? ` v${version}` : ''}`);
  return rows[0];
}

export async function setTemplateActive(q: Queryable, key: string, active: boolean) {
  const { rowCount } = await q.query('UPDATE form_templates SET active = $2 WHERE key = $1', [key, active]);
  if (!rowCount) throw notFound(`Form '${key}'`);
}

const SUBMISSION_SELECT = `SELECT s.*, ST_AsGeoJSON(s.location)::jsonb AS location_json FROM form_submissions s`;

export interface SubmitInput {
  templateKey: string;
  templateVersion?: number;
  data: Record<string, unknown>;
  capturedAt?: string | null;
  location?: unknown;
  /** Device-generated id; resubmitting the same id returns the original submission. */
  clientSubmissionId?: string;
}

export async function submitForm(ctx: Ctx, jobId: string, input: SubmitInput): Promise<{ submission: SubmissionRow; created: boolean }> {
  if (input.location != null) {
    assertGeometry(input.location);
    if ((input.location as { type: string }).type !== 'Point') throw unprocessable('invalid_location', 'form location must be a Point');
  }
  return withTx(ctx.db, async (tx) => {
    if (input.clientSubmissionId) {
      const { rows } = await tx.query<SubmissionRow>(`${SUBMISSION_SELECT} WHERE s.submitted_by = $1 AND s.client_submission_id = $2`, [ctx.principal.clientId, input.clientSubmissionId]);
      if (rows[0]) {
        if (rows[0].job_id !== jobId) throw conflict('client_submission_id_reused', 'clientSubmissionId was already used for another job');
        return { submission: rows[0], created: false };
      }
    }
    const job = await fetchJob(tx, jobId, ctx.principal);
    if (isTerminal(job.stage_category)) throw conflict('job_closed', `job is ${job.stage_category}`);
    const template = await getTemplate(tx, input.templateKey, input.templateVersion);
    if (!template.active) throw unprocessable('form_inactive', `form '${template.key}' is no longer in use`);
    if (template.job_types.length && !template.job_types.includes(job.job_type)) {
      throw unprocessable('form_not_applicable', `form '${template.key}' does not apply to '${job.job_type}' jobs`);
    }
    const validate = validatorFor(template);
    if (!validate(input.data)) {
      throw unprocessable('invalid_form_data', 'form data does not match the form schema', {
        problems: (validate.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message })),
      });
    }
    const id = newId('fsb');
    await tx.query(
      `INSERT INTO form_submissions (id, job_id, template_id, template_key, template_version, data, stage, location, captured_at, submitted_by, client_submission_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               CASE WHEN $8::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($8::text), 4326) END, $9, $10, $11)`,
      [id, jobId, template.id, template.key, template.version, input.data, job.stage,
        input.location == null ? null : JSON.stringify(input.location), input.capturedAt ?? null, ctx.principal.clientId, input.clientSubmissionId ?? null],
    );
    const { rows } = await tx.query<SubmissionRow>(`${SUBMISSION_SELECT} WHERE s.id = $1`, [id]);
    const submission = rows[0]!;
    await emitEvent(tx, {
      type: 'form.submitted', jobId, actor: actorOf(ctx.principal), requestId: ctx.requestId,
      data: { submission: submissionView(submission) },
    });
    return { submission, created: true };
  });
}

export async function listSubmissions(q: Queryable, jobId: string, p: Principal, templateKey?: string): Promise<SubmissionRow[]> {
  await fetchJob(q, jobId, p);
  const { rows } = await q.query<SubmissionRow>(
    `${SUBMISSION_SELECT} WHERE s.job_id = $1 AND ($2::text IS NULL OR s.template_key = $2) ORDER BY s.submitted_at, s.id`,
    [jobId, templateKey ?? null],
  );
  return rows;
}

export async function getSubmission(q: Queryable, id: string, p: Principal): Promise<SubmissionRow> {
  const { rows } = await q.query<SubmissionRow>(`${SUBMISSION_SELECT} WHERE s.id = $1`, [id]);
  if (!rows[0]) throw notFound('Form submission');
  await fetchJob(q, rows[0].job_id, p);
  return rows[0];
}
