import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import {
  CloudEvent,
  CreateJobBody,
  errorResponses,
  ExternalRefInput,
  FreeObject,
  Hold,
  IfMatchHeader,
  Job,
  JobListItem,
  ListJobsQuery,
  Nullable,
  NullableIn,
  Task,
  TransitionEvaluation,
  UpdateJobBody,
} from '../api/schemas.js';
import { badRequest, preconditionRequired } from '../lib/errors.js';
import { listEvents, toCloudEvent } from '../events/emit.js';
import { fetchJob, holdView, jobView, listHolds, listJobs, listTasks, taskView, type JobRow } from './repo.js';
import * as svc from './service.js';
import { availableTransitions } from '../workflow/engine.js';
import { getWorkflowById } from '../workflow/repo.js';

const IdParams = Type.Object({ id: Type.String() });

export const etag = (version: number) => `"${version}"`;

/** Parses `If-Match: "3"` (or W/"3") into a version number. */
export function parseIfMatch(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  if (!m) throw badRequest('invalid_if_match', 'If-Match must be the ETag returned by the API, e.g. "3"');
  return Number(m[1]);
}

function sendJob(reply: FastifyReply, job: JobRow, status = 200) {
  return reply.code(status).header('etag', etag(job.version)).send(jobView(job));
}

export async function jobRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const ctx = (req: FastifyRequest): svc.Ctx => ({ db: app.db, principal: req.principal!, requestId: req.id });
  const read = { preHandler: app.requireScope('jobs:read') };
  const write = { preHandler: app.requireScope('jobs:write') };
  const tags = ['jobs'];

  app.post('/jobs', {
    ...write,
    schema: {
      tags, summary: 'Create a job', body: CreateJobBody, headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String()) }),
      response: { 201: Job, ...errorResponses(400, 401, 403, 404, 409, 422) },
    },
  }, async (req, reply) => {
    const job = await svc.createJob(ctx(req), req.body);
    reply.header('location', `/jobs/${job.id}`);
    return sendJob(reply, job, 201);
  });

  app.get('/jobs', {
    ...read,
    schema: {
      tags, summary: 'List, search and filter jobs (cursor-paginated)',
      description: 'Newest first by default. With `sort`, pages use a keyset on (value, id), so paging is stable while jobs change. Pass `nextCursor` back as `cursor` with the same filters and sort.',
      querystring: ListJobsQuery,
      response: { 200: Type.Object({ items: Type.Array(JobListItem), nextCursor: Nullable(Type.String()) }), ...errorResponses(400, 401, 403) },
    },
  }, async (req) => listJobs(app.db, req.query, req.principal!));

  app.get('/jobs/:id', {
    ...read,
    schema: {
      tags, summary: 'Get a job', params: IdParams,
      querystring: Type.Object({ include: Type.Optional(Type.String({ description: 'Comma-separated: tasks, holds, transitions' })) }),
      response: {
        200: Type.Object({
          ...Job.properties,
          tasks: Type.Optional(Type.Array(Task)),
          holds: Type.Optional(Type.Array(Hold)),
          transitions: Type.Optional(Type.Array(TransitionEvaluation)),
        }),
        ...errorResponses(401, 403, 404),
      },
    },
  }, async (req, reply) => {
    const job = await fetchJob(app.db, req.params.id, req.principal!);
    const include = new Set((req.query.include ?? '').split(',').map((s) => s.trim()));
    const body: Record<string, unknown> = jobView(job);
    if (include.has('tasks')) body.tasks = (await listTasks(app.db, job.id)).map(taskView);
    if (include.has('holds')) body.holds = (await listHolds(app.db, job.id)).map(holdView);
    if (include.has('transitions')) {
      const wf = await getWorkflowById(app.db, job.workflow_id);
      body.transitions = availableTransitions(wf.definition, await svc.guardContext(app.db, job, req.principal!, job.custom_data, {}));
    }
    return reply.header('etag', etag(job.version)).send(body as never);
  });

  app.patch('/jobs/:id', {
    ...write,
    schema: {
      tags, summary: 'Update job fields (requires If-Match)',
      description: 'Stage cannot be changed here: use POST /jobs/{id}/transitions. customData is applied as a JSON Merge Patch.',
      params: IdParams, headers: IfMatchHeader, body: UpdateJobBody,
      response: { 200: Job, ...errorResponses(400, 401, 403, 404, 409, 412, 422, 428) },
    },
  }, async (req, reply) => {
    const expected = parseIfMatch(req.headers['if-match']);
    if (expected === undefined) throw preconditionRequired('PATCH requires an If-Match header with the job ETag');
    return sendJob(reply, await svc.updateJob(ctx(req), req.params.id, req.body, expected));
  });

  app.put('/jobs/by-external-ref/:system/:externalId', {
    ...write,
    schema: {
      tags, summary: 'Create or update the job linked to an external record',
      description: 'Lets source systems address jobs by their own ids. Creates the job (201) if no job is linked yet, otherwise applies the given fields as an update (200). Omitted fields are left unchanged.',
      params: Type.Object({ system: Type.String({ pattern: '^[a-z][a-z0-9_-]*$' }), externalId: Type.String() }),
      headers: IfMatchHeader,
      body: Type.Object({ ...CreateJobBody.properties, snapshot: Type.Optional(Type.Unknown()) }),
      response: { 200: Job, 201: Job, ...errorResponses(400, 401, 403, 404, 409, 412, 422) },
    },
  }, async (req, reply) => {
    const { created, job } = await svc.upsertByExternalRef(ctx(req), req.params, req.body, parseIfMatch(req.headers['if-match']));
    if (created) reply.header('location', `/jobs/${job.id}`);
    return sendJob(reply, job, created ? 201 : 200);
  });

  app.post('/jobs/:id/external-refs', {
    ...write,
    schema: { tags, summary: 'Link an external record to a job', params: IdParams, body: ExternalRefInput, response: { 200: Job, ...errorResponses(401, 403, 404, 409) } },
  }, async (req, reply) => sendJob(reply, await svc.linkExternalRef(ctx(req), req.params.id, req.body)));

  // --- Workflow transitions -------------------------------------------------

  app.get('/jobs/:id/transitions', {
    ...read,
    schema: {
      tags: ['workflow'], summary: 'Transitions available from the current stage, with blocking reasons', params: IdParams,
      response: { 200: Type.Object({ jobVersion: Type.Integer(), stage: Type.String(), transitions: Type.Array(TransitionEvaluation) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => svc.describeTransitions(ctx(req), req.params.id));

  app.post('/jobs/:id/transitions', {
    preHandler: app.requireScope('jobs:transition'),
    schema: {
      tags: ['workflow'], summary: 'Move a job through its workflow',
      description: 'The only way to change a job\'s stage. Guards are evaluated server-side; `input` is merged into customData before guards run. 409 `guard_failed` lists every failing guard.',
      params: IdParams, headers: IfMatchHeader,
      body: Type.Object({
        transition: Type.String({ minLength: 1 }),
        input: Type.Optional(FreeObject),
        comment: Type.Optional(Type.String({ maxLength: 5000 })),
      }),
      response: { 200: Job, ...errorResponses(400, 401, 403, 404, 409, 412, 422) },
    },
  }, async (req, reply) => sendJob(reply, await svc.transitionJob(ctx(req), req.params.id, req.body, parseIfMatch(req.headers['if-match']))));

  app.get('/jobs/:id/history', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: 'Audit history of a job (its events, oldest first)', params: IdParams,
      querystring: Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }),
      response: { 200: Type.Object({ events: Type.Array(CloudEvent), nextCursor: Nullable(Type.Integer()) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    await fetchJob(app.db, req.params.id, req.principal!);
    const limit = req.query.limit ?? 100;
    const rows = await listEvents(app.db, { after: req.query.after ?? 0, limit, jobId: req.params.id });
    return { events: rows.map(toCloudEvent), nextCursor: rows.length === limit ? rows[rows.length - 1]!.seq : null };
  });

  // --- Tasks ------------------------------------------------------------------

  app.get('/jobs/:id/tasks', {
    ...read,
    schema: { tags: ['tasks'], summary: 'List a job\'s tasks', params: IdParams, response: { 200: Type.Object({ items: Type.Array(Task) }), ...errorResponses(401, 403, 404) } },
  }, async (req) => {
    await fetchJob(app.db, req.params.id, req.principal!);
    return { items: (await listTasks(app.db, req.params.id)).map(taskView) };
  });

  app.post('/jobs/:id/tasks', {
    ...write,
    schema: {
      tags: ['tasks'], summary: 'Add a task for a department', params: IdParams,
      body: Type.Object({
        department: Type.String(),
        title: Type.String({ minLength: 1, maxLength: 300 }),
        description: Type.Optional(NullableIn(Type.String())),
        assignee: Type.Optional(NullableIn(Type.String())),
        dueAt: Type.Optional(NullableIn(Type.String({ format: 'date-time' }))),
      }),
      response: { 201: Task, ...errorResponses(401, 403, 404, 409, 422) },
    },
  }, async (req, reply) => {
    const task = await svc.createTask(ctx(req), req.params.id, req.body);
    return reply.code(201).header('etag', etag(task.version)).send(taskView(task));
  });

  app.get('/tasks/:id', {
    ...read,
    schema: { tags: ['tasks'], summary: 'Get a task', params: IdParams, response: { 200: Task, ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    const task = await svc.getTask(ctx(req), req.params.id);
    return reply.header('etag', etag(task.version)).send(taskView(task));
  });

  app.patch('/tasks/:id', {
    ...write,
    schema: {
      tags: ['tasks'], summary: 'Update a task (requires If-Match)', params: IdParams, headers: IfMatchHeader,
      body: Type.Object({
        status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('in_progress'), Type.Literal('done'), Type.Literal('cancelled')])),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
        description: Type.Optional(NullableIn(Type.String())),
        assignee: Type.Optional(NullableIn(Type.String())),
        dueAt: Type.Optional(NullableIn(Type.String({ format: 'date-time' }))),
      }, { additionalProperties: false }),
      response: { 200: Task, ...errorResponses(400, 401, 403, 404, 412, 428) },
    },
  }, async (req, reply) => {
    const expected = parseIfMatch(req.headers['if-match']);
    if (expected === undefined) throw preconditionRequired('PATCH requires an If-Match header with the task ETag');
    const task = await svc.updateTask(ctx(req), req.params.id, req.body, expected);
    return reply.header('etag', etag(task.version)).send(taskView(task));
  });

  // --- Holds ------------------------------------------------------------------

  app.get('/jobs/:id/holds', {
    ...read,
    schema: {
      tags: ['holds'], summary: 'List a job\'s holds', params: IdParams,
      querystring: Type.Object({ open: Type.Optional(Type.Boolean()) }),
      response: { 200: Type.Object({ items: Type.Array(Hold) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    await fetchJob(app.db, req.params.id, req.principal!);
    return { items: (await listHolds(app.db, req.params.id, req.query.open === true)).map(holdView) };
  });

  app.post('/jobs/:id/holds', {
    ...write,
    schema: {
      tags: ['holds'], summary: 'Put a job on hold (typed blocker)', params: IdParams,
      body: Type.Object({
        type: Type.String({ pattern: '^[a-z][a-z0-9_]*$', description: 'e.g. permit_pending, locate_pending, customer_unavailable, material_backorder, weather' }),
        reason: Type.Optional(NullableIn(Type.String())),
        ownerDepartment: Type.Optional(NullableIn(Type.String())),
        expectedClearAt: Type.Optional(NullableIn(Type.String({ format: 'date-time' }))),
      }),
      response: { 201: Hold, ...errorResponses(401, 403, 404, 409, 422) },
    },
  }, async (req, reply) => reply.code(201).send(holdView(await svc.addHold(ctx(req), req.params.id, req.body))));

  app.post('/jobs/:id/holds/clear', {
    ...write,
    schema: {
      tags: ['holds'], summary: 'Clear open holds by id and/or type', params: IdParams,
      body: Type.Object({
        holdIds: Type.Optional(Type.Array(Type.String())),
        types: Type.Optional(Type.Array(Type.String())),
        note: Type.Optional(NullableIn(Type.String())),
      }),
      response: { 200: Type.Object({ cleared: Type.Array(Hold) }), ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => ({ cleared: (await svc.clearHolds(ctx(req), req.params.id, req.body)).map(holdView) }));
}
