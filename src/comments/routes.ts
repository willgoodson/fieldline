import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses } from '../api/schemas.js';
import type { Ctx } from '../jobs/service.js';
import { AddCommentBody, Comment, EditCommentBody, ListCommentsQuery } from './schemas.js';
import { commentView, deleteComment, editComment, listComments, postComment } from './service.js';

const IdParams = Type.Object({ id: Type.String() });

/** Job notes and handoffs: a conversation on each job between the office and the crews. */
export async function commentRoutes(base: FastifyInstance): Promise<void> {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ['notes'];
  const read = { preHandler: app.requireScope('jobs:read') };
  const write = { preHandler: app.requireScope('jobs:write') };
  const ctx = (req: FastifyRequest): Ctx => ({ db: app.db, principal: req.principal!, requestId: req.id });

  app.get('/jobs/:id/comments', {
    ...read,
    schema: {
      tags, summary: "A job's notes, oldest first",
      description:
        'Technicians and contractors do not see office-only notes. Deleted notes stay in the thread with a null body. ' +
        'Page with `after` = the last id you have; `nextAfter` is null on the last page.',
      params: IdParams, querystring: ListCommentsQuery,
      response: { 200: Type.Object({ items: Type.Array(Comment), nextAfter: Type.Union([Type.String(), Type.Null()]) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const limit = req.query.limit ?? 200;
    const rows = await listComments(app.db, req.params.id, req.principal!, { after: req.query.after, limit });
    return { items: rows.map(commentView), nextAfter: rows.length === limit ? rows[rows.length - 1]!.id : null };
  });

  app.post('/jobs/:id/comments', {
    ...write,
    schema: {
      tags, summary: 'Leave a note on a job',
      description:
        'A note from the office alerts the crew booked on the job; a note from the field alerts the current stage\'s department. ' +
        'Only office users may post `office` notes. A repeated `clientCommentId` returns the first note with 200 instead of 201.',
      params: IdParams, body: AddCommentBody,
      response: { 200: Comment, 201: Comment, ...errorResponses(400, 401, 403, 404, 409, 422) },
    },
  }, async (req, reply) => {
    const { comment, created } = await postComment(ctx(req), req.params.id, req.body);
    return reply.code(created ? 201 : 200).send(commentView(comment));
  });

  app.patch('/comments/:id', {
    ...write,
    schema: {
      tags, summary: 'Edit your note (within 15 minutes of posting)',
      params: IdParams, body: EditCommentBody,
      response: { 200: Comment, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => commentView(await editComment(ctx(req), req.params.id, req.body)));

  app.delete('/comments/:id', {
    ...write,
    schema: {
      tags, summary: 'Delete a note (author or admin)',
      description: 'The note stays in the thread as "Note deleted" and its text is kept for the audit trail.',
      params: IdParams,
      response: { 200: Comment, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => commentView(await deleteComment(ctx(req), req.params.id)));
}
