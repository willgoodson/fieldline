import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, Nullable } from '../api/schemas.js';
import { unprocessable } from '../lib/errors.js';
import * as svc from './service.js';

const Integration = Type.Object({
  key: Type.String(),
  adapter: Type.String(),
  name: Type.String(),
  clientId: Type.String({ description: 'The API client the adapter acts as; every change it makes is recorded under it' }),
  config: Type.Record(Type.String(), Type.Unknown()),
  active: Type.Boolean(),
  inboundUrl: Type.String(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  last24h: Type.Optional(Type.Object({ processed: Type.Integer(), ignored: Type.Integer(), failed: Type.Integer() })),
  lastMessageAt: Type.Optional(Nullable(Type.String())),
});

const Message = Type.Object({
  id: Type.String(),
  integration: Type.String(),
  messageId: Type.String({ description: "The sender's webhook-id" }),
  type: Nullable(Type.String()),
  status: Type.String({ enum: ['processed', 'ignored', 'failed'] }),
  attempts: Type.Integer(),
  jobId: Nullable(Type.String()),
  result: Nullable(Type.Record(Type.String(), Type.Unknown())),
  error: Nullable(Type.Record(Type.String(), Type.Unknown())),
  payload: Type.Unknown(),
  receivedAt: Type.String(),
  processedAt: Type.String(),
});

const Key = Type.Object({ key: Type.String({ pattern: '^[a-z][a-z0-9_-]*$' }) });

export async function integrationRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ['integrations'];
  const manage = { preHandler: app.requireScope('integrations:manage') };

  await app.register(async (scope) => {
    const inbound = scope.withTypeProvider<TypeBoxTypeProvider>();
    // The signature covers the exact bytes sent, so inbound bodies are kept raw. Scoped to this route.
    inbound.addContentTypeParser(['application/json', 'application/cloudevents+json'], { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));

    inbound.post('/integrations/:key/inbound', {
      schema: {
        tags, summary: 'Receive a message from an external system',
        description:
          'Body: `{ "type": "...", "data": { ... } }`, signed per the Standard Webhooks spec (`webhook-id`, `webhook-timestamp`, `webhook-signature`) ' +
          'with the integration\'s inbound secret. No bearer token. Retries with the same `webhook-id` are answered from the first result. ' +
          'A message that fails on its data or on the job\'s state answers 422, is kept, and runs again on retry or replay.',
        params: Key,
        body: Type.String(),
        response: {
          200: Type.Object({ duplicate: Type.Boolean(), message: Message }),
          ...errorResponses(400, 401, 422),
        },
      },
    }, async (req) => {
      const headers = {
        'webhook-id': req.headers['webhook-id'] as string | undefined,
        'webhook-timestamp': req.headers['webhook-timestamp'] as string | undefined,
        'webhook-signature': req.headers['webhook-signature'] as string | undefined,
      };
      const out = await svc.receive(app.db, req.params.key, headers, req.body, req.id);
      if (out.message.status === 'failed') {
        const e = out.message.error ?? {};
        throw unprocessable(String(e.code ?? 'message_failed'), `message not applied: ${String(e.message ?? 'unknown error')}`, { messageId: out.message.id });
      }
      return out;
    });
  });

  app.get('/integrations/adapters', {
    ...manage,
    schema: {
      tags, summary: 'Adapters an integration can use, the messages each understands, and its config defaults',
      response: {
        200: Type.Object({
          items: Type.Array(Type.Object({
            key: Type.String(), name: Type.String(), description: Type.String(),
            messages: Type.Array(Type.Object({ type: Type.String(), description: Type.String() })),
            configDefaults: Type.Record(Type.String(), Type.Unknown()),
          })),
        }),
      },
    },
  }, async () => ({ items: svc.adapterCatalog() }));

  app.get('/integrations', {
    ...manage,
    schema: { tags, summary: 'List integrations with their last 24 hours of traffic', response: { 200: Type.Object({ items: Type.Array(Integration) }), ...errorResponses(401, 403) } },
  }, async () => ({ items: await svc.listIntegrations(app.db) }));

  app.put('/integrations/:key', {
    ...manage,
    schema: {
      tags, summary: 'Create or update an integration',
      description: 'Creating one also creates its service API client and returns the inbound signing secret once. The adapter cannot change later.',
      params: Key,
      body: Type.Object({
        adapter: Type.String(), name: Type.String({ minLength: 1 }),
        config: Type.Optional(Type.Record(Type.String(), Type.Unknown())), active: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      response: {
        200: Type.Object({ created: Type.Boolean(), integration: Integration, inboundSecret: Nullable(Type.String()) }),
        201: Type.Object({ created: Type.Boolean(), integration: Integration, inboundSecret: Nullable(Type.String()) }),
        ...errorResponses(400, 401, 403, 409),
      },
    },
  }, async (req, reply) => {
    const out = await svc.putIntegration(app.db, req.params.key, req.body);
    return reply.code(out.created ? 201 : 200).send(out);
  });

  app.post('/integrations/:key/rotate-secret', {
    ...manage,
    schema: { tags, summary: 'Issue a new inbound signing secret (the old one stops working at once)', params: Key, response: { 200: Type.Object({ inboundSecret: Type.String() }), ...errorResponses(401, 403, 404) } },
  }, async (req) => svc.rotateSecret(app.db, req.params.key));

  app.get('/integrations/:key/messages', {
    ...manage,
    schema: {
      tags, summary: 'Messages received, newest first', params: Key,
      querystring: Type.Object({
        status: Type.Optional(Type.Union([Type.Literal('processed'), Type.Literal('ignored'), Type.Literal('failed')])),
        jobId: Type.Optional(Type.String()),
        before: Type.Optional(Type.String({ description: 'nextCursor from the previous page' })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 50 })),
      }),
      response: { 200: Type.Object({ items: Type.Array(Message), nextCursor: Nullable(Type.String()) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => svc.listMessages(app.db, req.params.key, req.query));

  app.post('/integrations/:key/messages/:id/replay', {
    ...manage,
    schema: {
      tags, summary: 'Run a stored message again (after fixing the job or the config)',
      params: Type.Object({ key: Type.String(), id: Type.String() }),
      response: { 200: Message, ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req) => svc.replay(app.db, req.params.key, req.params.id, req.id));
}
