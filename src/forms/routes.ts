import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, FreeObject, Geometry, Key, Nullable } from '../api/schemas.js';
import type { Ctx } from '../jobs/service.js';
import { forbidden } from '../lib/errors.js';
import * as svc from './service.js';

const DateTime = Type.String({ format: 'date-time' });

const Template = Type.Object({
  id: Type.String(),
  key: Type.String(),
  version: Type.Integer(),
  name: Type.String(),
  description: Nullable(Type.String()),
  jobTypes: Type.Array(Type.String()),
  schema: FreeObject,
  ui: FreeObject,
  active: Type.Boolean(),
  createdAt: DateTime,
});

export const Submission = Type.Object({
  id: Type.String(),
  jobId: Type.String(),
  templateKey: Type.String(),
  templateVersion: Type.Integer(),
  data: FreeObject,
  stage: Type.String(),
  location: Nullable(FreeObject),
  capturedAt: Nullable(DateTime),
  submittedBy: Type.String(),
  submittedAt: DateTime,
  clientSubmissionId: Nullable(Type.String()),
});

export async function formRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const ctx = (req: FastifyRequest): Ctx => ({ db: app.db, principal: req.principal!, requestId: req.id });
  const tags = ['forms'];

  app.get('/form-templates', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: 'Latest version of each active form (optionally only those usable on a job type)',
      querystring: Type.Object({
        jobType: Type.Optional(Type.String()),
        includeRetired: Type.Optional(Type.Boolean({ description: 'Also list retired forms (needs admin:config); `active` tells them apart' })),
      }),
      response: { 200: Type.Object({ items: Type.Array(Template) }), ...errorResponses(401, 403) },
    },
  }, async (req) => {
    if (!req.query.includeRetired) return { items: (await svc.latestTemplates(app.db, req.query.jobType)).map(svc.templateView) };
    if (!req.principal!.scopes.includes('admin:config')) throw forbidden('includeRetired needs the admin:config scope');
    const { rows } = await app.db.query<svc.TemplateRow>(
      `SELECT DISTINCT ON (key) * FROM form_templates
       WHERE ($1::text IS NULL OR cardinality(job_types) = 0 OR $1 = ANY(job_types))
       ORDER BY key, version DESC`,
      [req.query.jobType ?? null],
    );
    return { items: rows.map(svc.templateView) };
  });

  app.get('/form-templates/:key/versions/:version', {
    preHandler: app.requireScope('jobs:read'),
    schema: { tags, summary: 'A specific form version', params: Type.Object({ key: Type.String(), version: Type.Integer({ minimum: 1 }) }), response: { 200: Template, ...errorResponses(404) } },
  }, async (req) => svc.templateView(await svc.getTemplate(app.db, req.params.key, req.params.version)));

  app.post('/form-templates', {
    preHandler: app.requireScope('admin:config'),
    schema: {
      tags, summary: 'Publish a form (creates the next immutable version of its key)',
      description: '`schema` is a JSON Schema (type: object) for submitted data; `ui` holds rendering hints (field order, labels, widgets) for clients.',
      body: Type.Object({
        key: Key, name: Type.String({ minLength: 1 }), description: Type.Optional(Nullable(Type.String())),
        jobTypes: Type.Optional(Type.Array(Key, { description: 'Job types the form applies to; empty or omitted = all' })),
        schema: FreeObject, ui: Type.Optional(FreeObject),
      }),
      response: { 201: Template, ...errorResponses(400, 401, 403, 422) },
    },
  }, async (req, reply) => reply.code(201).send(svc.templateView(await svc.publishTemplate(ctx(req), req.body))));

  app.patch('/form-templates/:key', {
    preHandler: app.requireScope('admin:config'),
    schema: {
      tags, summary: 'Retire or re-enable a form (all versions)', params: Type.Object({ key: Type.String() }),
      body: Type.Object({ active: Type.Boolean() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404) },
    },
  }, async (req, reply) => {
    await svc.setTemplateActive(app.db, req.params.key, req.body.active);
    return reply.code(204).send(null);
  });

  app.post('/jobs/:id/forms', {
    preHandler: app.requireScope('jobs:write'),
    schema: {
      tags, summary: 'Submit a form for a job',
      description: 'Send a device-generated `clientSubmissionId` so offline retries never create duplicates (a repeat returns 200 with the original).',
      params: Type.Object({ id: Type.String() }),
      body: Type.Object({
        templateKey: Key,
        templateVersion: Type.Optional(Type.Integer({ minimum: 1, description: 'Defaults to the latest version' })),
        data: FreeObject,
        capturedAt: Type.Optional(Nullable(DateTime)),
        location: Type.Optional(Nullable(Geometry)),
        clientSubmissionId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      }),
      response: { 200: Submission, 201: Submission, ...errorResponses(400, 401, 403, 404, 409, 422) },
    },
  }, async (req, reply) => {
    const { submission, created } = await svc.submitForm(ctx(req), req.params.id, req.body);
    return reply.code(created ? 201 : 200).send(svc.submissionView(submission));
  });

  app.get('/jobs/:id/forms', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: "A job's form submissions", params: Type.Object({ id: Type.String() }),
      querystring: Type.Object({ templateKey: Type.Optional(Type.String()) }),
      response: { 200: Type.Object({ items: Type.Array(Submission) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => ({ items: (await svc.listSubmissions(app.db, req.params.id, req.principal!, req.query.templateKey)).map(svc.submissionView) }));

  app.get('/form-submissions/:id', {
    preHandler: app.requireScope('jobs:read'),
    schema: { tags, summary: 'Get a form submission', params: Type.Object({ id: Type.String() }), response: { 200: Submission, ...errorResponses(401, 403, 404) } },
  }, async (req) => svc.submissionView(await svc.getSubmission(app.db, req.params.id, req.principal!)));
}
