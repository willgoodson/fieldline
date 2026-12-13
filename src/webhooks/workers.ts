import type { FastifyBaseLogger } from 'fastify';
import { withTx, type Db } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { toCloudEvent, typeMatches, type EventRow } from '../events/emit.js';
import { sign } from './signing.js';
import type { ObjectStore } from '../attachments/storage.js';
import { purgeStalePending } from '../attachments/service.js';
import { notifyBreaches } from '../sla/clock.js';
import { TRANSFORMS } from '../integrations/transforms.js';

export interface WorkerOptions {
  pollMs: number;
  batchSize: number;
  maxAttempts: number;
  /** Backoff for attempt n (1-based), in seconds. */
  backoffSeconds: (attempt: number) => number;
  requestTimeoutMs: number;
}

export const defaultWorkerOptions: WorkerOptions = {
  pollMs: 500,
  batchSize: 100,
  maxAttempts: 12,
  // 5s, 10s, 20s ... capped at 1h: roughly 3 hours of retries before a delivery goes dead.
  backoffSeconds: (n) => Math.min(5 * 2 ** (n - 1), 3600) * (0.8 + Math.random() * 0.4),
  requestTimeoutMs: 10_000,
};

interface SubscriptionRow {
  id: string;
  event_types: string[];
  target_key: string | null;
}

/** Events a workflow action addresses to one set-up target. */
const TARGETED = new Set(['job.sent', 'job.notified']);

/** Sent on request from /ops to check a receiver; never fanned out to other subscriptions. */
export const TEST_EVENT = 'webhook.test';

/**
 * POSTs one signed body (Standard Webhooks headers). Used by the delivery worker and by test sends,
 * so a test is signed exactly like a real delivery. Never throws: a network failure comes back as `error`.
 */
export async function postSigned(
  url: string, secret: string, webhookId: string, body: string, contentType: string, timeoutMs: number,
): Promise<{ status: number | null; error: string | null }> {
  const ts = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        'user-agent': 'field-jms-webhooks/1',
        'webhook-id': webhookId,
        'webhook-timestamp': String(ts),
        'webhook-signature': sign(secret, webhookId, ts, body),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    await res.body?.cancel();
    return { status: res.status, error: null };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    if (e.name === 'TimeoutError') return { status: null, error: `no answer within ${Math.round(timeoutMs / 1000)} s` };
    const why = e.cause?.code ?? e.cause?.message;
    return { status: null, error: why ? `${e.message}: ${why}` : e.message };
  }
}

/**
 * Outbox relay: reads committed events after its cursor and creates one pending
 * delivery per matching active subscription. Because events are committed in
 * seq order (see emit.ts), advancing the cursor never skips an event.
 */
export async function relayOnce(db: Db, batchSize: number): Promise<number> {
  return withTx(db, async (tx) => {
    const { rows: state } = await tx.query<{ last_seq: number }>('SELECT last_seq FROM outbox_relay_state FOR UPDATE');
    const last = state[0]!.last_seq;
    const { rows: events } = await tx.query<Pick<EventRow, 'seq' | 'type'> & { target: string | null }>(
      "SELECT seq, type, data ->> 'target' AS target FROM events WHERE seq > $1 ORDER BY seq LIMIT $2",
      [last, batchSize],
    );
    if (!events.length) return 0;
    const { rows: subs } = await tx.query<SubscriptionRow>('SELECT id, event_types, target_key FROM webhook_subscriptions WHERE active');
    const ids: string[] = [];
    const subIds: string[] = [];
    const seqs: number[] = [];
    for (const e of events) {
      // A test event goes only to the subscription it tests; POST /webhooks/{id}/test records that delivery itself.
      if (e.type === TEST_EVENT) continue;
      for (const s of subs) {
        const targeted = s.target_key !== null && TARGETED.has(e.type) && e.target === s.target_key;
        if (targeted || typeMatches(s.event_types, e.type)) {
          ids.push(newId('dlv'));
          subIds.push(s.id);
          seqs.push(e.seq);
        }
      }
    }
    if (ids.length) {
      await tx.query(
        `INSERT INTO webhook_deliveries (id, subscription_id, event_seq, status)
         SELECT * , 'pending' FROM unnest($1::text[], $2::text[], $3::bigint[])
         ON CONFLICT (subscription_id, event_seq) DO NOTHING`,
        [ids, subIds, seqs],
      );
    }
    await tx.query('UPDATE outbox_relay_state SET last_seq = $1', [events[events.length - 1]!.seq]);
    return events.length;
  });
}

interface ClaimedDelivery {
  id: string;
  attempts: number;
  url: string;
  secret: string;
  transform: string | null;
  transform_config: Record<string, unknown>;
  event: EventRow;
}

/** Claims due deliveries (lease via next_attempt_at, SKIP LOCKED so several workers can run) and sends them. */
export async function deliverOnce(db: Db, opts: WorkerOptions, log?: FastifyBaseLogger): Promise<number> {
  const leaseSeconds = Math.ceil(opts.requestTimeoutMs / 1000) + 30;
  const { rows } = await db.query<ClaimedDelivery>(
    `WITH due AS (
       SELECT id FROM webhook_deliveries
       WHERE status = 'pending' AND next_attempt_at <= now()
       ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE webhook_deliveries d SET next_attempt_at = now() + make_interval(secs => $2)
     FROM due, webhook_subscriptions s, events e
     WHERE d.id = due.id AND s.id = d.subscription_id AND e.seq = d.event_seq
     RETURNING d.id, d.attempts, s.url, s.secret, s.transform, s.transform_config, row_to_json(e.*) AS event`,
    [opts.batchSize, leaseSeconds],
  );
  await Promise.all(
    rows.map(async (d) => {
      const event = { ...d.event, occurred_at: new Date(d.event.occurred_at) };
      let status: number | null = null;
      let error: string | null = null;
      let payload: unknown = toCloudEvent(event);
      if (d.transform) {
        try {
          const t = TRANSFORMS[d.transform];
          if (!t) throw new Error(`unknown transform '${d.transform}'`);
          payload = await t.apply(db, event, d.transform_config);
        } catch (err) {
          error = `transform failed: ${(err as Error).message}`;
        }
        if (payload === null && error === null) {
          await db.query(`UPDATE webhook_deliveries SET status = 'skipped', attempts = $2, last_error = NULL WHERE id = $1`, [d.id, d.attempts + 1]);
          return;
        }
      }
      if (error === null) {
        const contentType = d.transform ? 'application/json' : 'application/cloudevents+json';
        ({ status, error } = await postSigned(d.url, d.secret, event.id, JSON.stringify(payload), contentType, opts.requestTimeoutMs));
      }
      const attempts = d.attempts + 1;
      if (status !== null && status >= 200 && status < 300) {
        await db.query(
          `UPDATE webhook_deliveries SET status = 'delivered', attempts = $2, last_status_code = $3, last_error = NULL, delivered_at = now() WHERE id = $1`,
          [d.id, attempts, status],
        );
        return;
      }
      const dead = attempts >= opts.maxAttempts;
      error ??= `HTTP ${status}`;
      log?.warn({ deliveryId: d.id, attempts, status, error, dead }, 'webhook delivery failed');
      await db.query(
        `UPDATE webhook_deliveries SET status = $2, attempts = $3, last_status_code = $4, last_error = $5,
                next_attempt_at = now() + make_interval(secs => $6) WHERE id = $1`,
        [d.id, dead ? 'dead' : 'pending', attempts, status, error.slice(0, 1000), dead ? 0 : opts.backoffSeconds(attempts)],
      );
    }),
  );
  return rows.length;
}

export async function purgeIdempotencyKeys(db: Db, olderThanHours = 24): Promise<number> {
  const { rowCount } = await db.query('DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)', [olderThanHours]);
  return rowCount ?? 0;
}

/** Runs relay + delivery loops until stopped. */
export function startWorkers(db: Db, log: FastifyBaseLogger, opts: WorkerOptions = defaultWorkerOptions, storage: ObjectStore | null = null) {
  let stopped = false;
  let lastPurge = 0;
  let lastSlaCheck = 0;
  const loop = async () => {
    while (!stopped) {
      try {
        const relayed = await relayOnce(db, opts.batchSize);
        const delivered = await deliverOnce(db, opts, log);
        if (Date.now() - lastSlaCheck > 30_000) {
          lastSlaCheck = Date.now();
          while ((await notifyBreaches(db)) > 0) { /* drain */ }
        }
        if (Date.now() - lastPurge > 10 * 60_000) {
          lastPurge = Date.now();
          await purgeIdempotencyKeys(db);
          if (storage) await purgeStalePending(db, storage);
        }
        if (relayed || delivered) continue; // keep draining
      } catch (err) {
        if (!stopped) log.error({ err }, 'worker loop error');
      }
      await new Promise((r) => setTimeout(r, opts.pollMs));
    }
  };
  const done = loop();
  return async () => {
    stopped = true;
    await done;
  };
}
