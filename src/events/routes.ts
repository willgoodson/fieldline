import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { CloudEvent, errorResponses } from '../api/schemas.js';
import { orgScope } from '../auth/principal.js';
import { listEvents, toCloudEvent } from './emit.js';

export async function eventRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();

  app.get('/events/head', {
    preHandler: app.requireScope('events:read'),
    schema: {
      tags: ['events'],
      summary: 'Current end of the event log',
      description: 'Use the returned `sequence` as `after` to follow only changes from now on.',
      response: { 200: Type.Object({ sequence: Type.Integer() }), ...errorResponses(401, 403) },
    },
  }, async () => {
    const { rows } = await app.db.query<{ seq: number }>('SELECT COALESCE(max(seq), 0) AS seq FROM events');
    return { sequence: rows[0]!.seq };
  });

  app.get('/events', {
    preHandler: app.requireScope('events:read'),
    schema: {
      tags: ['events'],
      summary: 'Change feed: every event after a cursor, in commit order',
      description:
        'Poll with `after` = the last `sequence` you processed (start at 0). Pages never skip an event, so a consumer can rebuild state ' +
        'or catch up after missed webhooks. `types` accepts exact types or prefixes such as `job.*`.',
      querystring: Type.Object({
        after: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 100 })),
        types: Type.Optional(Type.String({ description: 'Comma-separated event types or prefixes (job.*)' })),
        jobId: Type.Optional(Type.String()),
      }),
      response: {
        200: Type.Object({ events: Type.Array(CloudEvent), nextCursor: Type.Integer({ description: 'Pass as `after` for the next page' }) }),
        ...errorResponses(401, 403),
      },
    },
  }, async (req) => {
    const after = req.query.after ?? 0;
    const rows = await listEvents(app.db, {
      after,
      limit: req.query.limit ?? 100,
      types: req.query.types?.split(',').map((s) => s.trim()).filter(Boolean),
      jobId: req.query.jobId,
      orgId: orgScope(req.principal!),
    });
    return { events: rows.map(toCloudEvent), nextCursor: rows.length ? rows[rows.length - 1]!.seq : after };
  });
}
