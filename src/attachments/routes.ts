import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, FreeObject, Geometry, Nullable } from '../api/schemas.js';
import { AttachmentKind } from '../workflow/definition.js';
import type { Ctx } from '../jobs/service.js';
import { conflict } from '../lib/errors.js';
import * as svc from './service.js';

const DateTime = Type.String({ format: 'date-time' });

const Attachment = Type.Object({
  id: Type.String(),
  jobId: Type.String(),
  kind: Type.String(),
  filename: Type.String(),
  contentType: Type.String(),
  sizeBytes: Type.Integer(),
  status: Type.String({ enum: ['pending', 'stored', 'deleted'] }),
  tags: Type.Array(Type.String()),
  caption: Nullable(Type.String()),
  location: Nullable(FreeObject),
  capturedAt: Nullable(DateTime),
  stage: Type.String(),
  formSubmissionId: Nullable(Type.String()),
  uploadedBy: Type.String(),
  createdAt: DateTime,
  storedAt: Nullable(DateTime),
  deletedAt: Nullable(DateTime),
});

export async function attachmentRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const ctx = (req: FastifyRequest): Ctx => ({ db: app.db, principal: req.principal!, requestId: req.id });
  const store = () => svc.requireStore(app.storage);
  const tags = ['attachments'];
  const Id = Type.Object({ id: Type.String() });

  app.post('/jobs/:id/attachments', {
    preHandler: app.requireScope('jobs:write'),
    schema: {
      tags, summary: 'Start an upload: returns a presigned URL to PUT the file to',
      description:
        '1) POST metadata here; 2) PUT the bytes to `upload.url` with the given headers (directly to object storage); ' +
        '3) POST /attachments/{id}/complete. Only completed attachments count as evidence for workflow guards.',
      params: Id,
      body: Type.Object({
        kind: AttachmentKind,
        filename: Type.String({ minLength: 1, maxLength: 255 }),
        contentType: Type.String({ minLength: 3 }),
        sizeBytes: Type.Integer({ minimum: 1, maximum: svc.MAX_ATTACHMENT_BYTES }),
        tags: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9_-]*$', maxLength: 50 }), { maxItems: 20 })),
        caption: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
        location: Type.Optional(Nullable(Geometry)),
        capturedAt: Type.Optional(Nullable(DateTime)),
        formSubmissionId: Type.Optional(Nullable(Type.String())),
      }),
      response: {
        201: Type.Object({
          attachment: Attachment,
          upload: Type.Object({ method: Type.Literal('PUT'), url: Type.String(), headers: Type.Object({ 'content-type': Type.String() }), expiresAt: DateTime }),
        }),
        ...errorResponses(400, 401, 403, 404, 409, 422, 503),
      },
    },
  }, async (req, reply) => {
    const { attachment, upload } = await svc.startUpload(ctx(req), store(), req.params.id, req.body);
    return reply.code(201).send({ attachment: svc.attachmentView(attachment), upload });
  });

  app.post('/attachments/:id/complete', {
    preHandler: app.requireScope('jobs:write'),
    schema: {
      tags, summary: 'Finish an upload once the bytes are in storage (idempotent)', params: Id,
      response: { 200: Attachment, ...errorResponses(401, 403, 404, 409, 422, 503) },
    },
  }, async (req) => svc.attachmentView(await svc.completeUpload(ctx(req), store(), req.params.id)));

  app.get('/jobs/:id/attachments', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: "A job's attachments (stored ones by default)", params: Id,
      querystring: Type.Object({
        kind: Type.Optional(Type.String()), tag: Type.Optional(Type.String()),
        includePending: Type.Optional(Type.Boolean()), includeDeleted: Type.Optional(Type.Boolean()),
      }),
      response: { 200: Type.Object({ items: Type.Array(Attachment) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => ({ items: (await svc.listAttachments(app.db, req.params.id, req.principal!, req.query)).map(svc.attachmentView) }));

  app.get('/attachments/:id', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: 'Attachment metadata with a short-lived download URL', params: Id,
      response: { 200: Type.Object({ ...Attachment.properties, downloadUrl: Nullable(Type.String()) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const a = await svc.getAttachment(app.db, req.params.id, req.principal!);
    const downloadUrl = a.status === 'stored' && app.storage ? await app.storage.presignGet(a.storage_key, a.filename) : null;
    return { ...svc.attachmentView(a), downloadUrl };
  });

  app.get('/attachments/:id/download', {
    preHandler: app.requireScope('jobs:read'),
    schema: { tags, summary: 'Redirect to a short-lived download URL', params: Id, response: { 302: Type.Null(), ...errorResponses(401, 403, 404, 409, 503) } },
  }, async (req, reply) => {
    const a = await svc.getAttachment(app.db, req.params.id, req.principal!);
    if (a.status !== 'stored') throw conflict('not_stored', `attachment is ${a.status}`);
    return reply.redirect(await store().presignGet(a.storage_key, a.filename), 302);
  });

  app.delete('/attachments/:id', {
    preHandler: app.requireScope('jobs:write'),
    schema: { tags, summary: 'Delete an attachment (kept for audit, no longer counts as evidence)', params: Id, response: { 204: Type.Null(), ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    await svc.deleteAttachment(ctx(req), req.params.id);
    return reply.code(204).send(null);
  });
}
