import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, FreeObject, IfMatchHeader, Nullable } from '../api/schemas.js';
import { preconditionRequired } from '../lib/errors.js';
import { etag, parseIfMatch } from '../jobs/routes.js';
import type { Ctx } from '../jobs/service.js';
import * as svc from './service.js';

const Kind = Type.Union([Type.Literal('labor'), Type.Literal('material'), Type.Literal('equipment'), Type.Literal('unit')]);
const DateOnly = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD' });

const Code = Type.Object({
  code: Type.String(),
  kind: Type.String(),
  name: Type.String(),
  unit: Type.String(),
  active: Type.Boolean(),
  externalRef: Nullable(FreeObject),
  updatedAt: Type.String({ format: 'date-time' }),
});

export const UsageEntry = Type.Object({
  id: Type.String(),
  jobId: Type.String(),
  orgId: Type.String({ description: 'Whose books the entry lands on (crew org, contractor org, job org or internal)' }),
  crewId: Nullable(Type.String()),
  code: Type.String(),
  kind: Type.String(),
  unit: Type.String(),
  quantity: Type.Number(),
  workDate: Type.String(),
  worker: Nullable(Type.String()),
  notes: Nullable(Type.String()),
  status: Type.String({ enum: ['submitted', 'approved', 'rejected', 'deleted'] }),
  stage: Type.String({ description: 'Job stage when the entry was recorded' }),
  submittedBy: Type.String(),
  submittedAt: Type.String({ format: 'date-time' }),
  reviewedBy: Nullable(Type.String()),
  reviewedAt: Nullable(Type.String({ format: 'date-time' })),
  reviewNote: Nullable(Type.String()),
  clientEntryId: Nullable(Type.String()),
  version: Type.Integer(),
  updatedAt: Type.String({ format: 'date-time' }),
});

/** A correction to an entry; also the payload of the `updateUsage` sync command. */
export const UpdateUsageBody = Type.Object({
  code: Type.Optional(Type.String({ minLength: 1 })),
  quantity: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1_000_000 })),
  workDate: Type.Optional(DateOnly),
  crewId: Type.Optional(Nullable(Type.String())),
  worker: Type.Optional(Nullable(Type.String({ maxLength: 200 }))),
  notes: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
}, { additionalProperties: false });

export const RecordUsageBody = Type.Object({
  code: Type.String({ minLength: 1 }),
  quantity: Type.Number({ exclusiveMinimum: 0, maximum: 1_000_000 }),
  workDate: DateOnly,
  crewId: Type.Optional(Nullable(Type.String())),
  worker: Type.Optional(Nullable(Type.String({ maxLength: 200 }))),
  notes: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
  clientEntryId: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 200, description: 'Device-generated id; a repeat returns the original entry' }))),
}, { additionalProperties: false });

const Review = Type.Object({
  decision: Type.Union([Type.Literal('approve'), Type.Literal('reject')]),
  note: Type.Optional(Nullable(Type.String({ maxLength: 2000, description: 'Required when rejecting' }))),
});

export async function usageRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const ctx = (req: FastifyRequest): Ctx => ({ db: app.db, principal: req.principal!, requestId: req.id });
  const read = { preHandler: app.requireScope('jobs:read') };
  const write = { preHandler: app.requireScope('jobs:write') };
  const tags = ['time & materials'];

  // --- Codes ------------------------------------------------------------------

  app.get('/usage-codes', {
    ...read,
    schema: {
      tags, summary: 'Billable codes: labor, material, equipment and unit work',
      querystring: Type.Object({ kind: Type.Optional(Kind), active: Type.Optional(Type.Boolean()) }),
      response: { 200: Type.Object({ items: Type.Array(Code) }) },
    },
  }, async (req) => ({ items: (await svc.listCodes(app.db, req.query)).map(svc.codeView) }));

  app.put('/usage-codes/:code', {
    preHandler: app.requireScope('admin:config'),
    schema: {
      tags, summary: 'Create or update a code (usually synced from the ERP catalog)',
      params: Type.Object({ code: Type.String({ pattern: '^[A-Z0-9][A-Z0-9_.-]{0,63}$' }) }),
      body: Type.Object({
        kind: Kind, name: Type.String({ minLength: 1 }), unit: Type.String({ minLength: 1, maxLength: 20 }),
        active: Type.Optional(Type.Boolean()), externalRef: Type.Optional(Nullable(FreeObject)),
      }, { additionalProperties: false }),
      response: { 200: Code, 201: Code, ...errorResponses(400, 401, 403, 409) },
    },
  }, async (req, reply) => {
    const { created, code } = await svc.upsertCode(app.db, req.params.code, req.body);
    return reply.code(created ? 201 : 200).send(svc.codeView(code));
  });

  // --- Entries ----------------------------------------------------------------

  app.post('/jobs/:id/usage', {
    ...write,
    schema: {
      tags, summary: 'Record time or materials against a job',
      description: 'Entries start as `submitted`. Send `clientEntryId` from offline devices so a retry returns the original (200) instead of a duplicate.',
      params: Type.Object({ id: Type.String() }),
      body: RecordUsageBody,
      response: { 200: UsageEntry, 201: UsageEntry, ...errorResponses(400, 401, 403, 404, 409, 422) },
    },
  }, async (req, reply) => {
    const { created, entry } = await svc.recordUsage(ctx(req), req.params.id, req.body);
    return reply.code(created ? 201 : 200).header('etag', etag(entry.version)).send(svc.usageView(entry));
  });

  app.get('/jobs/:id/usage', {
    ...read,
    schema: {
      tags, summary: 'Time & materials on a job',
      params: Type.Object({ id: Type.String() }),
      querystring: Type.Object({ includeDeleted: Type.Optional(Type.Boolean()) }),
      response: { 200: Type.Object({ items: Type.Array(UsageEntry) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => ({ items: (await svc.listJobUsage(app.db, req.params.id, req.principal!, req.query.includeDeleted)).map(svc.usageView) }));

  app.get('/usage', {
    ...read,
    schema: {
      tags, summary: 'Export time & materials across jobs (billing, contractor pay)',
      description: 'Oldest first (or `order=newest`), paged with `cursor`. Filter `status=approved` for what is ready to bill or pay. Contractors only see their own org; technicians their own and their crews\' entries.',
      querystring: Type.Object({
        status: Type.Optional(Type.String({ description: 'Comma-separated: submitted, approved, rejected. Default: all three' })),
        orgId: Type.Optional(Type.String()),
        jobId: Type.Optional(Type.String()),
        code: Type.Optional(Type.String()),
        kind: Type.Optional(Kind),
        from: Type.Optional(DateOnly),
        to: Type.Optional(DateOnly),
        cursor: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
        submittedBy: Type.Optional(Type.String({ description: 'A client id, or `me`' })),
        order: Type.Optional(Type.Union([Type.Literal('oldest'), Type.Literal('newest')], { description: 'Default oldest (exports); newest for reading lists' })),
      }),
      response: {
        200: Type.Object({ items: Type.Array(Type.Intersect([UsageEntry, Type.Object({ jobNumber: Type.String() })])), nextCursor: Nullable(Type.String()) }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req) => svc.listUsage(app.db, req.principal!, req.query));

  app.get('/usage/:id', {
    ...read,
    schema: { tags, summary: 'Get one entry', params: Type.Object({ id: Type.String() }), response: { 200: UsageEntry, ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    const entry = await svc.getUsage(app.db, req.params.id, req.principal!);
    return reply.header('etag', etag(entry.version)).send(svc.usageView(entry));
  });

  app.patch('/usage/:id', {
    ...write,
    schema: {
      tags, summary: 'Correct an entry (requires If-Match)',
      description: 'The submitter or a reviewer can correct an entry until it is approved. Correcting a rejected entry resubmits it.',
      params: Type.Object({ id: Type.String() }), headers: IfMatchHeader,
      body: UpdateUsageBody,
      response: { 200: UsageEntry, ...errorResponses(400, 401, 403, 404, 409, 412, 422, 428) },
    },
  }, async (req, reply) => {
    const expected = parseIfMatch(req.headers['if-match']);
    if (expected === undefined) throw preconditionRequired('PATCH requires an If-Match header with the entry ETag');
    const entry = await svc.updateUsage(ctx(req), req.params.id, req.body, expected);
    return reply.header('etag', etag(entry.version)).send(svc.usageView(entry));
  });

  app.delete('/usage/:id', {
    ...write,
    schema: { tags, summary: 'Withdraw an entry that is not approved', params: Type.Object({ id: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404, 409) } },
  }, async (req, reply) => {
    await svc.deleteUsage(ctx(req), req.params.id);
    return reply.code(204).send(null);
  });

  app.post('/usage/:id/review', {
    ...write,
    schema: {
      tags, summary: 'Approve or reject an entry',
      description: 'Reviewers: admin, dispatcher, department lead, service. Nobody but an admin reviews their own entry. Rejecting needs a note. If-Match is optional.',
      params: Type.Object({ id: Type.String() }),
      body: Review,
      response: { 200: UsageEntry, ...errorResponses(400, 401, 403, 404, 409, 412, 422) },
    },
  }, async (req, reply) => {
    const entry = await svc.reviewUsage(ctx(req), req.params.id, req.body, parseIfMatch(req.headers['if-match']));
    return reply.header('etag', etag(entry.version)).send(svc.usageView(entry));
  });

  app.post('/usage/review', {
    ...write,
    schema: {
      tags, summary: 'Approve or reject many entries; each succeeds or fails on its own',
      body: Type.Intersect([Review, Type.Object({ ids: Type.Array(Type.String(), { minItems: 1, maxItems: 200 }) })]),
      response: {
        200: Type.Object({
          results: Type.Array(Type.Object({
            id: Type.String(), ok: Type.Boolean(), entry: Type.Optional(UsageEntry),
            error: Type.Optional(Type.Object({ status: Type.Integer(), code: Type.String(), detail: Type.String() })),
          })),
        }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req) => {
    const results = await svc.reviewMany(ctx(req), req.body.ids, { decision: req.body.decision, note: req.body.note });
    return { results: results.map((r) => (r.ok ? { id: r.id, ok: true, entry: svc.usageView(r.entry) } : r)) };
  });
}
