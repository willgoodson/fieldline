import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, FreeObject, Key, Nullable, PriorityT } from '../api/schemas.js';
import { withTx } from '../db/pool.js';
import { notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { actorOf } from '../auth/principal.js';
import { createClient, listClients, updateClient } from '../auth/clients.js';
import { RoleSchema, validateDefinition, WorkflowDefinition } from '../workflow/definition.js';
import * as wf from '../workflow/repo.js';
import { migrateJobs } from '../workflow/migrate-jobs.js';
import { createJobType, getJobType, jobTypeView, listJobTypes, updateJobType } from '../jobs/job-types.js';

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
    const { rows } = await app.db.query('INSERT INTO departments (key, name) VALUES ($1, $2) RETURNING key, name', [req.body.key, req.body.name]);
    return reply.code(201).send(rows[0]);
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
    const { rows } = await app.db.query('INSERT INTO orgs (id, key, name, kind) VALUES ($1, $2, $3, $4) RETURNING id, key, name, kind', [newId('org'), req.body.key, req.body.name, req.body.kind]);
    return reply.code(201).send(rows[0]);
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
      }, { additionalProperties: false }),
      response: { 200: Client, ...errorResponses(400, 401, 403, 404) },
    },
  }, async (req) => {
    const c = await updateClient(app.db, req.params.id, req.body);
    if (!c) throw notFound('Client');
    return c;
  });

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

  app.post('/workflows/validate', {
    ...config,
    schema: { tags, summary: 'Validate a workflow definition without saving it', body: Type.Object({ definition: FreeObject }), response: { 200: Problems } },
  }, async (req) => {
    const problems = validateDefinition(req.body.definition, await wf.knownDepartments(app.db), await wf.knownJobTypes(app.db));
    return { valid: problems.length === 0, problems };
  });
}
