import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, FreeObject, Key, Nullable, PriorityT } from '../api/schemas.js';
import { withTx } from '../db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { actorOf } from '../auth/principal.js';
import { createClient, listClients, resetSecret, updateClient } from '../auth/clients.js';
import { SCOPES } from '../auth/principal.js';
import { RoleSchema, validateDefinition, WorkflowDefinition } from '../workflow/definition.js';
import * as wf from '../workflow/repo.js';
import { migrateJobs } from '../workflow/migrate-jobs.js';
import { createJobType, getJobType, jobTypeView, listJobTypes, updateJobType, deleteJobType } from '../jobs/job-types.js';

const Client = Type.Object({
  id: Type.String(),
  name: Type.String(),
  role: Type.String(),
  scopes: Type.Array(Type.String()),
  orgId: Nullable(Type.String()),
  departments: Type.Array(Type.String()),
  active: Type.Boolean(),
  createdAt: Type.String({ format: 'date-time' }),
});

const JobType = Type.Object({
  key: Type.String(),
  name: Type.String(),
  description: Nullable(Type.String()),
  workflowKey: Type.String(),
  customFieldSchema: FreeObject,
  defaultPriority: Type.String(),
  active: Type.Boolean(),
  createdAt: Type.String({ format: 'date-time' }),
  updatedAt: Type.String({ format: 'date-time' }),
});

const Workflow = Type.Object({
  id: Type.String(),
  key: Type.String(),
  version: Type.Integer(),
  name: Type.String(),
  status: Type.String({ enum: ['draft', 'published', 'retired'] }),
  definition: FreeObject,
  createdAt: Type.String({ format: 'date-time' }),
  publishedAt: Nullable(Type.String({ format: 'date-time' })),
});

const Problems = Type.Object({ valid: Type.Boolean(), problems: Type.Array(Type.Object({ path: Type.String(), message: Type.String() })) });

export async function adminRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const config = { preHandler: app.requireScope('admin:config') };
  const readConfig = { preHandler: app.requireScope('jobs:read') };

  // --- Departments & orgs -----------------------------------------------------

  app.get('/departments', {
    ...readConfig,
    schema: { tags: ['organization'], summary: 'List departments', response: { 200: Type.Object({ items: Type.Array(Type.Object({ key: Type.String(), name: Type.String() })) }) } },
  }, async () => ({ items: (await app.db.query('SELECT key, name FROM departments ORDER BY key')).rows }));

  app.post('/departments', {
    ...config,
    schema: {
      tags: ['organization'], summary: 'Create a department', body: Type.Object({ key: Key, name: Type.String({ minLength: 1 }) }),
      response: { 201: Type.Object({ key: Type.String(), name: Type.String() }), ...errorResponses(401, 403, 409) },
    },
  }, async (req, reply) => {
    const { rows } = await app.db.query('INSERT INTO departments (key, name) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key, name', [req.body.key, req.body.name]);
    if (!rows[0]) throw conflict('already_exists', `department '${req.body.key}' already exists`);
    return reply.code(201).send(rows[0]);
  });

  app.patch('/departments/:key', {
    ...config,
    schema: {
      tags: ['organization'], summary: 'Rename a department (its key stays: workflows and people refer to it)',
      params: Type.Object({ key: Type.String() }), body: Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
      response: { 200: Type.Object({ key: Type.String(), name: Type.String() }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const { rows } = await app.db.query('UPDATE departments SET name = $2 WHERE key = $1 RETURNING key, name', [req.params.key, req.body.name]);
    if (!rows[0]) throw notFound(`Department '${req.params.key}'`);
    return rows[0];
  });

  app.delete('/departments/:key', {
    ...config,
    schema: {
      tags: ['organization'], summary: 'Delete a department nothing refers to',
      description: 'Refused while any workflow stage, task, crew, person or job still refers to it; the answer says which.',
      params: Type.Object({ key: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req, reply) => {
    const key = req.params.key;
    if (!(await app.db.query('SELECT 1 FROM departments WHERE key = $1', [key])).rowCount) throw notFound(`Department '${key}'`);
    const { rows: [use] } = await app.db.query(
      `SELECT (SELECT count(*)::int FROM crews WHERE department = $1) AS crews,
              (SELECT count(*)::int FROM api_clients WHERE $1 = ANY(departments)) AS people,
              (SELECT count(*)::int FROM jobs WHERE department = $1) AS jobs,
              COALESCE((SELECT array_agg(DISTINCT key ORDER BY key) FROM workflows
                        WHERE status <> 'retired' AND (
                          jsonb_path_exists(definition, '$.**.department ? (@ == $k)', jsonb_build_object('k', $1::text))
                          OR jsonb_path_exists(definition, '$.**.ownerDepartment ? (@ == $k)', jsonb_build_object('k', $1::text))
                          OR jsonb_path_exists(definition, '$.**.departments[*] ? (@ == $k)', jsonb_build_object('k', $1::text)))), '{}') AS workflows`,
      [key],
    );
    const parts = [
      use.workflows.length ? `workflow(s) ${use.workflows.join(', ')}` : '', use.crews ? `${use.crews} crew(s)` : '',
      use.people ? `${use.people} person/people` : '', use.jobs ? `${use.jobs} job(s)` : '',
    ].filter(Boolean);
    if (parts.length) throw conflict('department_in_use', `'${key}' is still used by ${parts.join(', ')}. Move them to another department first.`, use);
    try {
      await app.db.query('DELETE FROM departments WHERE key = $1', [key]);
    } catch (err) {
      if ((err as { code?: string }).code === '23503') throw conflict('department_in_use', `'${key}' is still referenced (tasks, holds or history). It has to stay.`);
      throw err;
    }
    return reply.code(204).send(null);
  });

  const Org = Type.Object({ id: Type.String(), key: Type.String(), name: Type.String(), kind: Type.String() });
  app.get('/orgs', {
    ...readConfig,
    schema: { tags: ['organization'], summary: 'List organizations (internal and contractors)', response: { 200: Type.Object({ items: Type.Array(Org) }) } },
  }, async () => ({ items: (await app.db.query('SELECT id, key, name, kind FROM orgs ORDER BY key')).rows }));

  app.post('/orgs', {
    ...config,
    schema: {
      tags: ['organization'], summary: 'Create an organization',
      body: Type.Object({ key: Type.String({ pattern: '^[a-z][a-z0-9_-]*$' }), name: Type.String({ minLength: 1 }), kind: Type.Union([Type.Literal('internal'), Type.Literal('contractor')]) }),
      response: { 201: Org, ...errorResponses(401, 403, 409) },
    },
  }, async (req, reply) => {
    const { rows } = await app.db.query(
      'INSERT INTO orgs (id, key, name, kind) VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING RETURNING id, key, name, kind',
      [newId('org'), req.body.key, req.body.name, req.body.kind],
    );
    if (!rows[0]) throw conflict('already_exists', `organization '${req.body.key}' already exists`);
    return reply.code(201).send(rows[0]);
  });

  app.patch('/orgs/:id', {
    ...config,
    schema: {
      tags: ['organization'], summary: 'Rename an organization',
      params: Type.Object({ id: Type.String() }), body: Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
      response: { 200: Org, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const { rows } = await app.db.query('UPDATE orgs SET name = $2 WHERE id = $1 RETURNING id, key, name, kind', [req.params.id, req.body.name]);
    if (!rows[0]) throw notFound('Organization');
    return rows[0];
  });

  app.delete('/orgs/:id', {
    ...config,
    schema: {
      tags: ['organization'], summary: 'Delete an organization nothing refers to',
      description: 'Refused while it has people, crews or jobs; deactivate its people instead.',
      params: Type.Object({ id: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req, reply) => {
    const id = req.params.id;
    if (!(await app.db.query('SELECT 1 FROM orgs WHERE id = $1', [id])).rowCount) throw notFound('Organization');
    const { rows: [use] } = await app.db.query(
      `SELECT (SELECT count(*)::int FROM api_clients WHERE org_id = $1) AS people, (SELECT count(*)::int FROM crews WHERE org_id = $1) AS crews,
              (SELECT count(*)::int FROM jobs WHERE assigned_org_id = $1) AS jobs`, [id],
    );
    const parts = [use.people ? `${use.people} person/people` : '', use.crews ? `${use.crews} crew(s)` : '', use.jobs ? `${use.jobs} job(s)` : ''].filter(Boolean);
    if (parts.length) throw conflict('org_in_use', `This organization still has ${parts.join(', ')}. Deactivate its people instead.`, use);
    try {
      await app.db.query('DELETE FROM orgs WHERE id = $1', [id]);
    } catch (err) {
      if ((err as { code?: string }).code === '23503') throw conflict('org_in_use', 'This organization is still referenced (time & materials or history). It has to stay.');
      throw err;
    }
    return reply.code(204).send(null);
  });

  // --- API clients ------------------------------------------------------------

  const clients = { preHandler: app.requireScope('admin:clients') };
  app.get('/clients', { ...clients, schema: { tags: ['auth'], summary: 'List API clients', response: { 200: Type.Object({ items: Type.Array(Client) }) } } },
    async () => ({ items: await listClients(app.db) }));

  app.post('/clients', {
    ...clients,
    schema: {
      tags: ['auth'], summary: 'Create an API client (the secret is returned once)',
      body: Type.Object({
        name: Type.String({ minLength: 1 }),
        role: RoleSchema,
        scopes: Type.Array(Type.String()),
        orgId: Type.Optional(Nullable(Type.String())),
        departments: Type.Optional(Type.Array(Type.String())),
      }),
      response: { 201: Type.Object({ client: Client, secret: Type.String() }), ...errorResponses(400, 401, 403, 422) },
    },
  }, async (req, reply) => reply.code(201).send(await createClient(app.db, req.body)));

  app.patch('/clients/:id', {
    ...clients,
    schema: {
      tags: ['auth'], summary: 'Update or deactivate an API client', params: Type.Object({ id: Type.String() }),
      body: Type.Object({
        name: Type.Optional(Type.String()), active: Type.Optional(Type.Boolean()), role: Type.Optional(RoleSchema),
        scopes: Type.Optional(Type.Array(Type.String())), departments: Type.Optional(Type.Array(Type.String())),
        orgId: Type.Optional(Nullable(Type.String())),
      }, { additionalProperties: false }),
      response: { 200: Client, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => {
    // Never let an admin lock themselves out by accident.
    if (req.params.id === req.principal!.clientId && (req.body.active === false || (req.body.scopes && !req.body.scopes.includes('admin:clients')))) {
      throw conflict('self_lockout', 'You cannot deactivate yourself or remove your own admin:clients scope. Ask another admin.');
    }
    const c = await updateClient(app.db, req.params.id, req.body, actorOf(req.principal!));
    if (!c) throw notFound('Client');
    return c;
  });

  app.post('/clients/:id/secret', {
    ...clients,
    schema: {
      tags: ['auth'], summary: 'Reset a client\'s secret (the new one is returned once)',
      description: 'The old secret stops working at once. Tokens already handed out expire on their own (JMS_TOKEN_TTL_SECONDS); deactivate the client to cut them off now.',
      params: Type.Object({ id: Type.String() }),
      response: { 200: Type.Object({ client: Client, secret: Type.String() }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const r = await resetSecret(app.db, req.params.id, actorOf(req.principal!));
    if (!r) throw notFound('Client');
    return r;
  });

  app.get('/scopes', {
    ...clients,
    schema: { tags: ['auth'], summary: 'Every scope a client can be given', response: { 200: Type.Object({ items: Type.Array(Type.String()) }) } },
  }, async () => ({ items: [...SCOPES] }));

  // --- Job types --------------------------------------------------------------

  app.get('/job-types', { ...readConfig, schema: { tags: ['configuration'], summary: 'List job types', response: { 200: Type.Object({ items: Type.Array(JobType) }) } } },
    async () => ({ items: (await listJobTypes(app.db)).map(jobTypeView) }));

  app.get('/job-types/:key', {
    ...readConfig,
    schema: { tags: ['configuration'], summary: 'Get a job type', params: Type.Object({ key: Type.String() }), response: { 200: JobType, ...errorResponses(404) } },
  }, async (req) => jobTypeView(await getJobType(app.db, req.params.key)));

  app.post('/job-types', {
    ...config,
    schema: {
      tags: ['configuration'], summary: 'Create a job type',
      description: 'customFieldSchema is a JSON Schema (type: object) for job customData. Put stage-specific requirements in workflow guards, not in `required`.',
      body: Type.Object({
        key: Key, name: Type.String({ minLength: 1 }), description: Type.Optional(Type.String()), workflowKey: Key,
        customFieldSchema: Type.Optional(FreeObject), defaultPriority: Type.Optional(PriorityT),
      }),
      response: { 201: JobType, ...errorResponses(400, 401, 403, 409, 422) },
    },
  }, async (req, reply) => reply.code(201).send(jobTypeView(await createJobType(app.db, req.body))));

  app.patch('/job-types/:key', {
    ...config,
    schema: {
      tags: ['configuration'], summary: 'Update a job type', params: Type.Object({ key: Type.String() }),
      body: Type.Object({
        name: Type.Optional(Type.String()), description: Type.Optional(Type.String()), workflowKey: Type.Optional(Key),
        customFieldSchema: Type.Optional(FreeObject), defaultPriority: Type.Optional(PriorityT), active: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      response: { 200: JobType, ...errorResponses(400, 401, 403, 404, 422) },
    },
  }, async (req) => jobTypeView(await updateJobType(app.db, req.params.key, req.body)));

  app.delete('/job-types/:key', {
    ...config,
    schema: {
      tags: ['configuration'], summary: 'Delete an unused job type',
      description: 'Only while no job has this type and no published workflow creates or checks jobs of it. Otherwise switch it off with PATCH active=false.',
      params: Type.Object({ key: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req, reply) => {
    await deleteJobType(app.db, req.params.key);
    return reply.code(204).send(null);
  });

  // --- Workflows --------------------------------------------------------------

  const tags = ['workflow'];
  app.get('/workflows', {
    ...readConfig,
    schema: {
      tags, summary: 'List workflows and their versions',
      response: { 200: Type.Object({ items: Type.Array(Type.Object({ key: Type.String(), name: Type.String(), versions: Type.Array(FreeObject) })) }) },
    },
  }, async () => ({ items: await wf.listWorkflows(app.db) }));

  app.get('/workflows/:key/versions/:version', {
    ...readConfig,
    schema: {
      tags, summary: 'Get one workflow version', params: Type.Object({ key: Type.String(), version: Type.Integer({ minimum: 1 }) }),
      response: { 200: Workflow, ...errorResponses(404) },
    },
  }, async (req) => {
    const row = await wf.getVersion(app.db, req.params.key, req.params.version);
    if (!row) throw notFound('Workflow version');
    return wf.workflowView(row);
  });

  app.get('/workflows/:key/draft', {
    ...config,
    schema: { tags, summary: 'Get the editable draft', params: Type.Object({ key: Type.String() }), response: { 200: Workflow, ...errorResponses(401, 403, 404) } },
  }, async (req) => {
    const row = await wf.getDraft(app.db, req.params.key);
    if (!row) throw notFound('Draft');
    return wf.workflowView(row);
  });

  app.put('/workflows/:key/draft', {
    ...config,
    schema: {
      tags, summary: 'Create or replace the draft (next version) of a workflow',
      params: Type.Object({ key: Key }),
      body: Type.Object({ name: Type.String({ minLength: 1 }), definition: WorkflowDefinition }),
      response: { 200: Workflow, ...errorResponses(400, 401, 403, 422) },
    },
  }, async (req) => wf.workflowView(await withTx(app.db, (tx) => wf.saveDraft(tx, req.params.key, req.body.name, req.body.definition))));

  app.delete('/workflows/:key/draft', {
    ...config,
    schema: { tags, summary: 'Discard the draft', params: Type.Object({ key: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    await withTx(app.db, (tx) => wf.discardDraft(tx, req.params.key));
    return reply.code(204).send(null);
  });

  app.get('/workflows/:key/jobs', {
    ...readConfig,
    schema: {
      tags, summary: 'Open and active jobs per version and stage',
      description: 'Shows how much in-flight work is still on older versions before deciding whether to migrate it.',
      params: Type.Object({ key: Type.String() }),
      response: { 200: Type.Object({ items: Type.Array(Type.Object({ version: Type.Integer(), openJobs: Type.Integer(), stages: Type.Record(Type.String(), Type.Integer()) })) }) },
    },
  }, async (req) => ({ items: await wf.jobsByVersion(app.db, req.params.key) }));

  app.post('/workflows/:key/migrations', {
    ...config,
    schema: {
      tags, summary: 'Move in-flight jobs to another published version',
      description:
        'Jobs keep the version they were created under unless migrated here. Stages keep their key unless `stageMap` says otherwise; ' +
        'a job whose stage has no match blocks the whole call (nothing moves). Run with `dryRun: true` first. ' +
        'Emits `job.workflow_migrated`, plus `job.stage_changed` for jobs whose stage key changes. No guards or actions run.',
      params: Type.Object({ key: Type.String() }),
      body: Type.Object({
        fromVersion: Type.Integer({ minimum: 1 }),
        toVersion: Type.Optional(Type.Integer({ minimum: 1, description: 'Default: latest published' })),
        stageMap: Type.Optional(Type.Record(Type.String(), Type.String())),
        jobIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 1000 })),
        dryRun: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      response: {
        200: Type.Object({
          dryRun: Type.Boolean(), applied: Type.Boolean(), fromVersion: Type.Integer(), toVersion: Type.Integer(),
          summary: Type.Object({ jobs: Type.Integer(), movable: Type.Integer(), failed: Type.Integer() }),
          items: Type.Array(Type.Object({
            jobId: Type.String(), number: Type.String(), fromStage: Type.String(), toStage: Nullable(Type.String()), ok: Type.Boolean(), error: Type.Optional(Type.String()),
          })),
        }),
        ...errorResponses(400, 401, 403, 404, 422),
      },
    },
  }, async (req) => migrateJobs(app.db, req.params.key, req.body, actorOf(req.principal!), req.id));

  app.post('/workflows/:key/draft/publish', {
    ...config,
    schema: {
      tags, summary: 'Publish the draft; new jobs use it, existing jobs keep their version',
      params: Type.Object({ key: Type.String() }), response: { 200: Workflow, ...errorResponses(401, 403, 404, 422) },
    },
  }, async (req) => wf.workflowView(await withTx(app.db, (tx) => wf.publishDraft(tx, req.params.key, actorOf(req.principal!), req.id))));

  app.post('/workflows/:key/retire', {
    ...config,
    schema: {
      tags, summary: 'Retire a workflow: no new jobs start on it',
      description: 'Jobs already running keep their version and carry on. Job types that use it are switched off. Undo with /restore.',
      params: Type.Object({ key: Type.String() }),
      response: {
        200: Type.Object({ key: Type.String(), retiredVersions: Type.Array(Type.Integer()), deactivatedJobTypes: Type.Array(Type.String()), openJobs: Type.Integer() }),
        ...errorResponses(401, 403, 404, 409),
      },
    },
  }, async (req) => withTx(app.db, (tx) => wf.retireWorkflow(tx, req.params.key, actorOf(req.principal!), req.id)));

  app.post('/workflows/:key/restore', {
    ...config,
    schema: {
      tags, summary: 'Undo a retire',
      description: 'Its versions are published again. Job types stay switched off until you turn them back on.',
      params: Type.Object({ key: Type.String() }),
      response: { 200: Type.Object({ key: Type.String(), restoredVersions: Type.Array(Type.Integer()) }), ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req) => withTx(app.db, (tx) => wf.restoreWorkflow(tx, req.params.key, actorOf(req.principal!), req.id)));

  app.delete('/workflows/:key', {
    ...config,
    schema: {
      tags, summary: 'Delete a workflow that was never used',
      description: 'Removes every version. Refused once any job was created on it or a job type points at it: retire it instead.',
      params: Type.Object({ key: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req, reply) => {
    await withTx(app.db, (tx) => wf.deleteWorkflow(tx, req.params.key, actorOf(req.principal!), req.id));
    return reply.code(204).send(null);
  });

  app.post('/workflows/validate', {
    ...config,
    schema: { tags, summary: 'Validate a workflow definition without saving it', body: Type.Object({ definition: FreeObject }), response: { 200: Problems } },
  }, async (req) => {
    const problems = validateDefinition(req.body.definition, await wf.knownDepartments(app.db), await wf.knownJobTypes(app.db));
    return { valid: problems.length === 0, problems };
  });
}
