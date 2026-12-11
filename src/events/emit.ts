import type { Tx, Queryable } from '../db/pool.js';
import { newId } from '../lib/ids.js';

/** Serializes event writers so `events.seq` order equals commit order (see migration 001). */
const EVENT_WRITE_LOCK = 727002;

export interface Actor {
  clientId: string;
  name: string;
  role: string;
}

export interface NewEvent {
  type: string;
  jobId?: string | null;
  subject?: string | null;
  actor: Actor;
  requestId?: string | null;
  data: Record<string, unknown>;
}

export interface EventRow {
  seq: number;
  id: string;
  type: string;
  subject: string | null;
  job_id: string | null;
  actor: Actor;
  request_id: string | null;
  data: Record<string, unknown>;
  occurred_at: Date;
}

/**
 * Appends an event inside the caller's transaction. The event becomes visible
 * (to the change feed and the webhook relay) only if the transaction commits,
 * which is the transactional-outbox guarantee.
 */
export async function emitEvent(tx: Tx, e: NewEvent): Promise<EventRow> {
  await tx.query('SELECT pg_advisory_xact_lock($1)', [EVENT_WRITE_LOCK]);
  const { rows } = await tx.query<EventRow>(
    `INSERT INTO events (id, type, subject, job_id, actor, request_id, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [newId('evt'), e.type, e.subject ?? e.jobId ?? null, e.jobId ?? null, e.actor, e.requestId ?? null, e.data],
  );
  return rows[0]!;
}

/** CloudEvents 1.0 (structured JSON) representation used by the API and webhooks. */
export function toCloudEvent(e: EventRow) {
  return {
    specversion: '1.0' as const,
    id: e.id,
    source: '/field-jms',
    type: e.type,
    subject: e.subject,
    time: e.occurred_at.toISOString(),
    datacontenttype: 'application/json' as const,
    sequence: e.seq,
    data: { actor: e.actor, requestId: e.request_id, ...e.data },
  };
}

export interface EventQuery {
  after: number;
  limit: number;
  types?: string[];
  jobId?: string;
  orgId?: string | null;
}

/** Matches exact types or prefixes written as `job.*`. */
export function typeMatches(patterns: string[], type: string): boolean {
  return patterns.some((p) => (p.endsWith('*') ? type.startsWith(p.slice(0, -1)) : p === type));
}

export async function listEvents(q: Queryable, f: EventQuery): Promise<EventRow[]> {
  const where = ['e.seq > $1'];
  const params: unknown[] = [f.after];
  if (f.jobId) {
    params.push(f.jobId);
    where.push(`e.job_id = $${params.length}`);
  }
  if (f.types?.length) {
    const exact = f.types.filter((t) => !t.endsWith('*'));
    const prefixes = f.types.filter((t) => t.endsWith('*')).map((t) => t.slice(0, -1).replace(/[\\%_]/g, '\\$&') + '%');
    const ors: string[] = [];
    if (exact.length) {
      params.push(exact);
      ors.push(`e.type = ANY($${params.length})`);
    }
    if (prefixes.length) {
      params.push(prefixes);
      ors.push(`e.type LIKE ANY($${params.length})`);
    }
    where.push(`(${ors.join(' OR ')})`);
  }
  if (f.orgId) {
    params.push(f.orgId);
    where.push(`EXISTS (SELECT 1 FROM jobs j WHERE j.id = e.job_id AND j.assigned_org_id = $${params.length})`);
  }
  params.push(f.limit);
  const { rows } = await q.query<EventRow>(
    `SELECT e.* FROM events e WHERE ${where.join(' AND ')} ORDER BY e.seq LIMIT $${params.length}`,
    params,
  );
  return rows;
}
