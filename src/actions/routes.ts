import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, Nullable } from '../api/schemas.js';
import { badRequest, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { newWebhookSecret } from '../webhooks/signing.js';
import { TRANSFORMS } from '../integrations/transforms.js';

/**
 * Action targets: the places workflow `send` and `notify` actions deliver to, set up once
 * by an admin (billing, the 811 center, an SMS gateway) and named by key in workflows.
 * Each is a webhook subscription with a key, so it gets the same signing, retries and
 * delivery history as any webhook.
 */
interface TargetRow {
  id: string;
  target_key: string;
  name: string;
  url: string;
  transform: string | null;
  transform_config: Record<string, unknown>;
  active: boolean;
  created_at: Date;
}

const targetView = (t: TargetRow) => ({
  key: t.target_key,
  name: t.name,
  url: t.url,
  transform: t.transform,
  transformConfig: t.transform_config,
  active: t.active,
  subscriptionId: t.id,
  createdAt: t.created_at.toISOString(),
});

const Target = Type.Object({
  key: Type.String(),
  name: Type.String(),
  url: Type.String(),
  transform: Nullable(Type.String()),
  transformConfig: Type.Record(Type.String(), Type.Unknown()),
  active: Type.Boolean(),
  subscriptionId: Type.String({ description: 'Its deliveries are at /webhooks/{subscriptionId}/deliveries' }),
  createdAt: Type.String(),
});

const Notification = Type.Object({
  id: Type.String(),
  jobId: Nullable(Type.String()),
  jobNumber: Nullable(Type.String()),
  message: Type.String(),
  urgent: Type.Boolean(),
  createdAt: Type.String(),
  readAt: Nullable(Type.String()),
});

export async function actionRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const config = { preHandler: app.requireScope('admin:config') };
  const tags = ['configuration'];

  app.get('/action-targets', {
    ...config, // URLs and transform settings are internal setup, not for contractors or techs
    schema: { tags, summary: 'Targets that workflow send and notify actions can name', response: { 200: Type.Object({ items: Type.Array(Target) }), ...errorResponses(401, 403) } },
  }, async () => {
    const { rows } = await app.db.query<TargetRow>('SELECT * FROM webhook_subscriptions WHERE target_key IS NOT NULL ORDER BY target_key');
    return { items: rows.map(targetView) };
  });

  app.put('/action-targets/:key', {
    ...config,
    schema: {
      tags, summary: 'Set up (or change) a target for workflow actions',
      description: 'Creating one returns its signing secret once. Receivers verify it per the Standard Webhooks spec.',
      params: Type.Object({ key: Type.String({ pattern: '^[a-z][a-z0-9_-]*$' }) }),
      body: Type.Object({
        name: Type.String({ minLength: 1 }),
        url: Type.String(),
        transform: Type.Optional(Nullable(Type.String())),
        transformConfig: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        active: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      response: {
        200: Type.Object({ target: Target, secret: Nullable(Type.String()) }),
        201: Type.Object({ target: Target, secret: Nullable(Type.String()) }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req, reply) => {
    const b = req.body;
    try {
      const u = new URL(b.url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
    } catch {
      throw badRequest('invalid_url', 'url must be an absolute http(s) URL');
    }
    if (b.transform && !TRANSFORMS[b.transform]) throw badRequest('unknown_transform', `unknown transform '${b.transform}'; known: ${Object.keys(TRANSFORMS).join(', ')}`);
    const { rows: existing } = await app.db.query<TargetRow>('SELECT * FROM webhook_subscriptions WHERE target_key = $1', [req.params.key]);
    if (existing[0]) {
      const { rows } = await app.db.query<TargetRow>(
        `UPDATE webhook_subscriptions SET name = $2, url = $3, transform = CASE WHEN $4 THEN $5 ELSE transform END,
                transform_config = COALESCE($6, transform_config), active = COALESCE($7, active)
         WHERE target_key = $1 RETURNING *`,
        [req.params.key, b.name, b.url, b.transform !== undefined, b.transform ?? null, b.transformConfig ? JSON.stringify(b.transformConfig) : null, b.active ?? null],
      );
      return { target: targetView(rows[0]!), secret: null };
    }
    const secret = newWebhookSecret();
    const { rows } = await app.db.query<TargetRow>(
      `INSERT INTO webhook_subscriptions (id, name, url, secret, event_types, owner_client, transform, transform_config, target_key, active)
       VALUES ($1, $2, $3, $4, '{}', $5, $6, $7, $8, $9) RETURNING *`,
      [newId('whk'), b.name, b.url, secret, req.principal!.clientId, b.transform ?? null, JSON.stringify(b.transformConfig ?? {}), req.params.key, b.active ?? true],
    );
    return reply.code(201).send({ target: targetView(rows[0]!), secret });
  });

  app.delete('/action-targets/:key', {
    ...config,
    schema: { tags, summary: 'Remove a target (workflows naming it then send nothing)', params: Type.Object({ key: Type.String() }), response: { 204: Type.Null(), ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    const { rowCount } = await app.db.query('DELETE FROM webhook_subscriptions WHERE target_key = $1', [req.params.key]);
    if (!rowCount) throw notFound('Action target');
    return reply.code(204).send(null);
  });

  // --- the caller's own alerts --------------------------------------------------

  app.get('/me/notifications', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags: ['notifications'], summary: 'Your alerts from workflow notify actions, newest first',
      querystring: Type.Object({ unread: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })) }),
      response: { 200: Type.Object({ unread: Type.Integer(), items: Type.Array(Notification) }), ...errorResponses(401, 403) },
    },
  }, async (req) => {
    const me = req.principal!.clientId;
    const [{ rows }, { rows: count }] = await Promise.all([
      app.db.query(
        `SELECT n.*, j.number AS job_number FROM notifications n LEFT JOIN jobs j ON j.id = n.job_id
         WHERE n.recipient = $1 AND (NOT $2 OR n.read_at IS NULL) ORDER BY n.created_at DESC, n.id DESC LIMIT $3`,
        [me, req.query.unread === true, req.query.limit ?? 50],
      ),
      app.db.query<{ n: number }>('SELECT count(*)::int AS n FROM notifications WHERE recipient = $1 AND read_at IS NULL', [me]),
    ]);
    return {
      unread: count[0]!.n,
      items: rows.map((n) => ({
        id: n.id, jobId: n.job_id, jobNumber: n.job_number, message: n.message, urgent: n.urgent,
        createdAt: n.created_at.toISOString(), readAt: n.read_at?.toISOString() ?? null,
      })),
    };
  });

  app.post('/me/notifications/read', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags: ['notifications'], summary: 'Mark alerts read (some, or all)',
      body: Type.Object({ ids: Type.Optional(Type.Array(Type.String())), all: Type.Optional(Type.Boolean()) }),
      response: { 200: Type.Object({ marked: Type.Integer() }), ...errorResponses(400, 401, 403) },
    },
  }, async (req) => {
    if (!req.body.ids?.length && !req.body.all) throw badRequest('selector_required', 'give ids or all: true');
    const { rowCount } = await app.db.query(
      `UPDATE notifications SET read_at = now() WHERE recipient = $1 AND read_at IS NULL AND ($2 OR id = ANY($3::text[]))`,
      [req.principal!.clientId, req.body.all === true, req.body.ids ?? []],
    );
    return { marked: rowCount ?? 0 };
  });
}
