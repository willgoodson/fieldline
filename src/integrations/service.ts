import { withTx, type Db, type Queryable } from '../db/pool.js';
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { createClient, loadActivePrincipal } from '../auth/clients.js';
import { newWebhookSecret, verify } from '../webhooks/signing.js';
import { ADAPTERS } from './adapters.js';

interface IntegrationRow {
  key: string;
  adapter: string;
  name: string;
  client_id: string;
  inbound_secret: string;
  config: Record<string, unknown>;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

interface MessageRow {
  id: string;
  integration: string;
  message_id: string;
  type: string | null;
  payload: { type?: unknown; data?: unknown };
  status: 'processed' | 'ignored' | 'failed';
  attempts: number;
  job_id: string | null;
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  received_at: Date;
  processed_at: Date;
}

export const integrationView = (r: IntegrationRow, stats?: { processed: number; ignored: number; failed: number; last_at: Date | null }) => ({
  key: r.key,
  adapter: r.adapter,
  name: r.name,
  clientId: r.client_id,
  config: r.config,
  active: r.active,
  inboundUrl: `/integrations/${r.key}/inbound`,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  ...(stats ? { last24h: { processed: stats.processed, ignored: stats.ignored, failed: stats.failed }, lastMessageAt: stats.last_at?.toISOString() ?? null } : {}),
});

export const messageView = (m: MessageRow) => ({
  id: m.id,
  integration: m.integration,
  messageId: m.message_id,
  type: m.type,
  status: m.status,
  attempts: m.attempts,
  jobId: m.job_id,
  result: m.result,
  error: m.error,
  payload: m.payload,
  receivedAt: m.received_at.toISOString(),
  processedAt: m.processed_at.toISOString(),
});
export type MessageView = ReturnType<typeof messageView>;

async function getIntegration(q: Queryable, key: string): Promise<IntegrationRow> {
  const { rows } = await q.query<IntegrationRow>('SELECT * FROM integrations WHERE key = $1', [key]);
  if (!rows[0]) throw notFound(`Integration '${key}'`);
  return rows[0];
}

/** Runs a stored message through its adapter and records the outcome. Data errors are kept as `failed` for replay. */
async function run(db: Db, integ: IntegrationRow, messageId: string, payload: MessageRow['payload'], requestId: string): Promise<MessageRow> {
  const adapter = ADAPTERS[integ.adapter];
  if (!adapter) throw new Error(`integration '${integ.key}' uses unknown adapter '${integ.adapter}'`);
  const principal = await loadActivePrincipal(db, integ.client_id);
  if (!principal) throw forbidden(`the API client for integration '${integ.key}' is disabled`);
  const type = typeof payload.type === 'string' ? payload.type : null;

  let status: MessageRow['status'];
  let jobId: string | null = null;
  let result: Record<string, unknown> | null = null;
  let error: Record<string, unknown> | null = null;
  try {
    if (!type) throw badRequest('invalid_message', 'message needs a string `type`');
    const data = payload.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw badRequest('invalid_message', 'message needs an object `data`');
    const outcome = await adapter.handle({ ctx: { db, principal, requestId }, integration: integ.key, config: { ...adapter.configDefaults, ...integ.config } }, type, data as Record<string, unknown>);
    ({ status } = outcome);
    jobId = outcome.jobId ?? null;
    result = outcome.result;
  } catch (err) {
    // Only the sender's data or the job's state can cause a 4xx; anything else is ours, and the sender should retry.
    if (!(err instanceof ApiError) || err.status >= 500) throw err;
    status = 'failed';
    error = { status: err.status, code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) };
    jobId = typeof err.details?.jobId === 'string' ? err.details.jobId : null;
  }
  const { rows } = await db.query<MessageRow>(
    `INSERT INTO integration_messages (id, integration, message_id, type, payload, status, job_id, result, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (integration, message_id) DO UPDATE SET
       status = EXCLUDED.status, attempts = integration_messages.attempts + 1, job_id = COALESCE(EXCLUDED.job_id, integration_messages.job_id),
       result = EXCLUDED.result, error = EXCLUDED.error, processed_at = now()
     RETURNING *`,
    [newId('msg'), integ.key, messageId, type, JSON.stringify(payload), status, jobId, result && JSON.stringify(result), error && JSON.stringify(error)],
  );
  return rows[0]!;
}

/**
 * Receives one message from an external system. Messages are signed per the
 * Standard Webhooks spec with the integration's inbound secret; `webhook-id`
 * de-duplicates retries. A message that already succeeded is not run again.
 */
export async function receive(db: Db, key: string, headers: Record<string, string | undefined>, rawBody: string, requestId: string) {
  const { rows } = await db.query<IntegrationRow>('SELECT * FROM integrations WHERE key = $1 AND active', [key]);
  const integ = rows[0];
  // Same answer for unknown, inactive and badly signed: callers learn nothing without the secret.
  if (!integ || !verify(integ.inbound_secret, headers, rawBody)) throw unauthorized('invalid or missing webhook signature');
  let payload: MessageRow['payload'];
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw badRequest('invalid_json', 'body is not valid JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw badRequest('invalid_message', 'body must be a JSON object');
  const messageId = headers['webhook-id']!;
  const { rows: seen } = await db.query<MessageRow>('SELECT * FROM integration_messages WHERE integration = $1 AND message_id = $2', [key, messageId]);
  if (seen[0] && seen[0].status !== 'failed') return { duplicate: true, message: messageView(seen[0]) };
  return { duplicate: false, message: messageView(await run(db, integ, messageId, payload, requestId)) };
}

export async function replay(db: Db, key: string, id: string, requestId: string) {
  const integ = await getIntegration(db, key);
  const { rows } = await db.query<MessageRow>('SELECT * FROM integration_messages WHERE integration = $1 AND id = $2', [key, id]);
  if (!rows[0]) throw notFound('Message');
  if (!integ.active) throw conflict('integration_inactive', `integration '${key}' is inactive`);
  return messageView(await run(db, integ, rows[0].message_id, rows[0].payload, requestId));
}

export async function listIntegrations(q: Queryable) {
  const { rows } = await q.query<IntegrationRow & { processed: number; ignored: number; failed: number; last_at: Date | null }>(
    `SELECT i.*,
            count(m.*) FILTER (WHERE m.status = 'processed')::int AS processed,
            count(m.*) FILTER (WHERE m.status = 'ignored')::int AS ignored,
            count(m.*) FILTER (WHERE m.status = 'failed')::int AS failed,
            (SELECT max(received_at) FROM integration_messages WHERE integration = i.key) AS last_at
     FROM integrations i LEFT JOIN integration_messages m ON m.integration = i.key AND m.processed_at > now() - interval '24 hours'
     GROUP BY i.key ORDER BY i.key`,
  );
  return rows.map((r) => integrationView(r, r));
}

export async function listMessages(q: Queryable, key: string, f: { status?: string; jobId?: string; limit?: number; before?: string }) {
  await getIntegration(q, key);
  const { rows } = await q.query<MessageRow>(
    `SELECT * FROM integration_messages WHERE integration = $1 AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR job_id = $3)
       AND ($4::text IS NULL OR id < $4)
     ORDER BY id DESC LIMIT $5`,
    [key, f.status ?? null, f.jobId ?? null, f.before ?? null, f.limit ?? 50],
  );
  return { items: rows.map(messageView), nextCursor: rows.length === (f.limit ?? 50) ? rows.at(-1)!.id : null };
}

export interface PutIntegration {
  adapter: string;
  name: string;
  config?: Record<string, unknown>;
  active?: boolean;
}

/** Creates an integration (with its own service API client and inbound secret, returned once) or updates one. */
export async function putIntegration(db: Db, key: string, body: PutIntegration) {
  if (!ADAPTERS[body.adapter]) throw badRequest('unknown_adapter', `unknown adapter '${body.adapter}'; known: ${Object.keys(ADAPTERS).join(', ')}`);
  return withTx(db, async (tx) => {
    const { rows: existing } = await tx.query<IntegrationRow>('SELECT * FROM integrations WHERE key = $1 FOR UPDATE', [key]);
    if (existing[0]) {
      if (existing[0].adapter !== body.adapter) throw conflict('adapter_fixed', `integration '${key}' uses the '${existing[0].adapter}' adapter; create a new integration to change it`);
      const { rows } = await tx.query<IntegrationRow>(
        `UPDATE integrations SET name = $2, config = COALESCE($3, config), active = COALESCE($4, active), updated_at = now() WHERE key = $1 RETURNING *`,
        [key, body.name, body.config ? JSON.stringify(body.config) : null, body.active ?? null],
      );
      if (body.active !== undefined) await tx.query('UPDATE api_clients SET active = $2 WHERE id = $1', [rows[0]!.client_id, body.active]);
      return { created: false, integration: integrationView(rows[0]!), inboundSecret: null };
    }
    const { client } = await createClient(tx, {
      name: `integration:${key}`, role: 'service', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], orgId: null, departments: [],
    });
    const secret = newWebhookSecret();
    const { rows } = await tx.query<IntegrationRow>(
      `INSERT INTO integrations (key, adapter, name, client_id, inbound_secret, config, active) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [key, body.adapter, body.name, client.id, secret, JSON.stringify(body.config ?? {}), body.active ?? true],
    );
    return { created: true, integration: integrationView(rows[0]!), inboundSecret: secret };
  });
}

export async function rotateSecret(db: Db, key: string) {
  await getIntegration(db, key);
  const secret = newWebhookSecret();
  await db.query('UPDATE integrations SET inbound_secret = $2, updated_at = now() WHERE key = $1', [key, secret]);
  return { inboundSecret: secret };
}

export function adapterCatalog() {
  return Object.values(ADAPTERS).map(({ key, name, description, messages, configDefaults }) => ({ key, name, description, messages, configDefaults }));
}
