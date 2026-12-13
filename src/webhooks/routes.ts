import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, Nullable } from '../api/schemas.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { newWebhookSecret } from './signing.js';
import { postSigned, TEST_EVENT } from './workers.js';
import { TRANSFORMS } from '../integrations/transforms.js';
import { withTx } from '../db/pool.js';
import { actorOf } from '../auth/principal.js';
import { emitEvent, toCloudEvent } from '../events/emit.js';

interface SubscriptionRow {
  id: string;
  name: string;
  url: string;
  secret: string;
  event_types: string[];
  active: boolean;
  owner_client: string;
  transform: string | null;
  transform_config: Record<string, unknown>;
  target_key: string | null;
  created_at: Date;
}

const subscriptionView = (s: SubscriptionRow) => ({
  id: s.id,
  name: s.name,
  url: s.url,
  eventTypes: s.event_types,
  active: s.active,
  ownerClient: s.owner_client,
  transform: s.transform,
  transformConfig: s.transform_config,
  targetKey: s.target_key,
  createdAt: s.created_at.toISOString(),
});

const Subscription = Type.Object({
  id: Type.String(),
  name: Type.String(),
  url: Type.String(),
  eventTypes: Type.Array(Type.String()),
  active: Type.Boolean(),
  ownerClient: Type.String(),
  transform: Nullable(Type.String({ description: 'Payload transform, or null for CloudEvents' })),
  transformConfig: Type.Record(Type.String(), Type.Unknown()),
  targetKey: Nullable(Type.String({ description: 'Set for action targets: workflow send/notify actions deliver here' })),
  createdAt: Type.String({ format: 'date-time' }),
});

const Delivery = Type.Object({
  id: Type.String(),
  subscriptionId: Type.String(),
  eventSeq: Type.Integer(),
  eventType: Type.String(),
  status: Type.String({ enum: ['pending', 'delivered', 'dead', 'skipped'] }),
  attempts: Type.Integer(),
  nextAttemptAt: Type.String({ format: 'date-time' }),
  lastStatusCode: Nullable(Type.Integer()),
  lastError: Nullable(Type.String()),
  createdAt: Type.String({ format: 'date-time' }),
  deliveredAt: Nullable(Type.String({ format: 'date-time' })),
});

const EventTypes = Type.Array(Type.String({ pattern: '^(\\*|[a-z_]+(\\.[a-z_]+)*(\\.\\*)?)$' }), {
  minItems: 1,
  description: 'Exact event types or prefixes, e.g. ["job.*", "task.completed"]; ["*"] for everything',
});

const TransformFields = {
  transform: Type.Optional(Nullable(Type.String({ description: 'Send a receiver-specific payload instead of the CloudEvent; see GET /webhooks/transforms' }))),
  transformConfig: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
};

function checkTransform(t: string | null | undefined) {
  if (t && !TRANSFORMS[t]) throw badRequest('unknown_transform', `unknown transform '${t}'; known: ${Object.keys(TRANSFORMS).join(', ')}`);
}

function checkUrl(url: string) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw badRequest('invalid_url', 'url must be an absolute http(s) URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw badRequest('invalid_url', 'url must be http or https');
}

export async function webhookRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ['webhooks'];
  const manage = {
    preHandler: [
      app.requireScope('webhooks:manage'),
      // Event filtering by org is not applied to webhooks, so contractors use the scoped change feed instead.
      async (req: FastifyRequest) => {
        if (req.principal!.role === 'contractor') throw forbidden('contractors cannot subscribe to webhooks; use GET /events');
      },
    ],
  };

  /** Loads a subscription the caller owns (admins see all). */
  async function owned(req: FastifyRequest, id: string): Promise<SubscriptionRow> {
    const { rows } = await app.db.query<SubscriptionRow>('SELECT * FROM webhook_subscriptions WHERE id = $1', [id]);
    const s = rows[0];
    if (!s || (req.principal!.role !== 'admin' && s.owner_client !== req.principal!.clientId)) throw notFound('Webhook subscription');
    return s;
  }

  app.post('/webhooks', {
    ...manage,
    schema: {
      tags, summary: 'Subscribe a URL to events',
      description: 'Returns the signing secret once. Deliveries are CloudEvents (structured JSON) signed per the Standard Webhooks spec.',
      body: Type.Object({ name: Type.String({ minLength: 1 }), url: Type.String(), eventTypes: EventTypes, ...TransformFields }),
      response: { 201: Type.Object({ ...Subscription.properties, secret: Type.String() }), ...errorResponses(400, 401, 403) },
    },
  }, async (req, reply) => {
    checkUrl(req.body.url);
    checkTransform(req.body.transform);
    const secret = newWebhookSecret();
    const { rows } = await app.db.query<SubscriptionRow>(
      `INSERT INTO webhook_subscriptions (id, name, url, secret, event_types, owner_client, transform, transform_config)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [newId('whk'), req.body.name, req.body.url, secret, req.body.eventTypes, req.principal!.clientId, req.body.transform || null, req.body.transformConfig ?? {}],
    );
    return reply.code(201).send({ ...subscriptionView(rows[0]!), secret });
  });

  app.get('/webhooks/transforms', {
    ...manage,
    schema: {
      tags, summary: 'Payload transforms a subscription can use',
      response: { 200: Type.Object({ items: Type.Array(Type.Object({ key: Type.String(), name: Type.String(), description: Type.String(), eventTypes: Type.Array(Type.String()) })) }) },
    },
  }, async () => ({ items: Object.values(TRANSFORMS).map(({ key, name, description, eventTypes }) => ({ key, name, description, eventTypes })) }));

  app.get('/webhooks', {
    ...manage,
    schema: { tags, summary: 'List your webhook subscriptions', response: { 200: Type.Object({ items: Type.Array(Subscription) }), ...errorResponses(401, 403) } },
  }, async (req) => {
    const all = req.principal!.role === 'admin';
    const { rows } = await app.db.query<SubscriptionRow>(
      `SELECT * FROM webhook_subscriptions WHERE ($1 OR owner_client = $2) ORDER BY target_key NULLS FIRST, created_at`,
      [all, req.principal!.clientId],
    );
    return { items: rows.map(subscriptionView) };
  });

  app.patch('/webhooks/:id', {
    ...manage,
    schema: {
      tags, summary: 'Update a subscription', params: Type.Object({ id: Type.String() }),
      body: Type.Object({ name: Type.Optional(Type.String()), url: Type.Optional(Type.String()), eventTypes: Type.Optional(EventTypes), active: Type.Optional(Type.Boolean()), ...TransformFields }, { additionalProperties: false }),
      response: { 200: Subscription, ...errorResponses(400, 401, 403, 404) },
    },
  }, async (req) => {
    await owned(req, req.params.id);
    if (req.body.url) checkUrl(req.body.url);
    checkTransform(req.body.transform);
    const { rows } = await app.db.query<SubscriptionRow>(
      `UPDATE webhook_subscriptions SET name = COALESCE($2, name), url = COALESCE($3, url),
              event_types = COALESCE($4, event_types), active = COALESCE($5, active),
              transform = CASE WHEN $6 THEN $7 ELSE transform END, transform_config = COALESCE($8, transform_config)
       WHERE id = $1 RETURNING *`,
      [req.params.id, req.body.name ?? null, req.body.url ?? null, req.body.eventTypes ?? null, req.body.active ?? null,
        // `|| null`: body coercion turns a JSON null into "" for nullable strings.
        req.body.transform !== undefined, req.body.transform || null, req.body.transformConfig ?? null],
    );
    return subscriptionView(rows[0]!);
  });

  app.delete('/webhooks/:id', {
    ...manage,
    schema: { tags, summary: 'Delete a subscription and its delivery history', params: Type.Object({ id: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    await owned(req, req.params.id);
    await app.db.query('DELETE FROM webhook_subscriptions WHERE id = $1', [req.params.id]);
    return reply.code(204).send(null);
  });

  app.get('/webhooks/:id/deliveries', {
    ...manage,
    schema: {
      tags, summary: 'Delivery attempts for a subscription (newest first)', params: Type.Object({ id: Type.String() }),
      querystring: Type.Object({
        status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('delivered'), Type.Literal('dead'), Type.Literal('skipped')])),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 100 })),
      }),
      response: { 200: Type.Object({ items: Type.Array(Delivery) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    await owned(req, req.params.id);
    const { rows } = await app.db.query(
      `SELECT d.*, e.type AS event_type FROM webhook_deliveries d JOIN events e ON e.seq = d.event_seq
       WHERE d.subscription_id = $1 AND ($2::text IS NULL OR d.status = $2)
       ORDER BY d.event_seq DESC LIMIT $3`,
      [req.params.id, req.query.status ?? null, req.query.limit ?? 100],
    );
    return {
      items: rows.map((d) => ({
        id: d.id,
        subscriptionId: d.subscription_id,
        eventSeq: d.event_seq,
        eventType: d.event_type,
        status: d.status,
        attempts: d.attempts,
        nextAttemptAt: d.next_attempt_at.toISOString(),
        lastStatusCode: d.last_status_code,
        lastError: d.last_error,
        createdAt: d.created_at.toISOString(),
        deliveredAt: d.delivered_at?.toISOString() ?? null,
      })),
    };
  });

  app.post('/webhooks/:id/redeliver', {
    ...manage,
    schema: {
      tags, summary: 'Re-queue dead (or specific) deliveries for immediate retry', params: Type.Object({ id: Type.String() }),
      body: Type.Object({ deliveryIds: Type.Optional(Type.Array(Type.String())), allDead: Type.Optional(Type.Boolean()) }),
      response: { 200: Type.Object({ requeued: Type.Integer() }), ...errorResponses(400, 401, 403, 404) },
    },
  }, async (req) => {
    await owned(req, req.params.id);
    if (!req.body.deliveryIds?.length && !req.body.allDead) throw badRequest('selector_required', 'give deliveryIds or allDead: true');
    const { rowCount } = await app.db.query(
      `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
       WHERE subscription_id = $1 AND status <> 'pending'
         AND (($2::text[] IS NOT NULL AND id = ANY($2)) OR ($3 AND status = 'dead'))`,
      [req.params.id, req.body.deliveryIds?.length ? req.body.deliveryIds : null, req.body.allDead === true],
    );
    return { requeued: rowCount ?? 0 };
  });

  app.post('/webhooks/:id/test', {
    ...manage,
    schema: {
      tags, summary: 'Send a test event to the subscription now',
      description:
        `Sends one \`${TEST_EVENT}\` CloudEvent, signed like every delivery, straight to the subscription's URL (paused or not; ` +
        'transforms are not applied) and answers with the receiver\'s HTTP status and the time it took. ' +
        'The attempt is kept in the delivery history; it is not retried.',
      params: Type.Object({ id: Type.String() }),
      response: {
        200: Type.Object({
          ok: Type.Boolean({ description: 'The receiver answered 2xx' }),
          status: Nullable(Type.Integer({ description: "The receiver's HTTP status, or null when it could not be reached" })),
          latencyMs: Type.Integer(),
          error: Type.Optional(Type.String()),
          eventId: Type.String(),
          deliveryId: Type.String(),
        }),
        ...errorResponses(401, 403, 404),
      },
    },
  }, async (req) => {
    const s = await owned(req, req.params.id);
    const event = await withTx(app.db, (tx) => emitEvent(tx, {
      type: TEST_EVENT, subject: `webhook:${s.id}`, actor: actorOf(req.principal!), requestId: req.id,
      data: { subscriptionId: s.id, message: 'Test event from the Field JMS. No action is needed.' },
    }));
    const started = performance.now();
    const { status, error } = await postSigned(s.url, s.secret, event.id, JSON.stringify(toCloudEvent(event)), 'application/cloudevents+json', 10_000);
    const latencyMs = Math.round(performance.now() - started);
    const ok = status !== null && status >= 200 && status < 300;
    const deliveryId = newId('dlv');
    const lastError = ok ? null : (error ?? `HTTP ${status}`);
    await app.db.query(
      `INSERT INTO webhook_deliveries (id, subscription_id, event_seq, status, attempts, last_status_code, last_error, delivered_at)
       VALUES ($1, $2, $3, $4, 1, $5, $6, CASE WHEN $7 THEN now() END)`,
      [deliveryId, s.id, event.seq, ok ? 'delivered' : 'dead', status, lastError?.slice(0, 1000) ?? null, ok],
    );
    return { ok, status, latencyMs, ...(lastError ? { error: lastError } : {}), eventId: event.id, deliveryId };
  });
}
