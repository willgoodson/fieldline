import type { Queryable } from '../db/pool.js';
import type { EventRow } from '../events/emit.js';
import { fetchJob, jobView, type JobView } from '../jobs/repo.js';

/**
 * Outbound transforms. A webhook subscription normally receives each event as
 * a CloudEvent. A subscription with a transform instead receives the payload
 * a particular receiver expects (a billing system, an 811 provider), built from
 * the event and the current record. Returning null skips the event: the
 * delivery is marked `skipped` and nothing is sent.
 *
 * Transforms only read. They never change the JMS; receivers answer through
 * their inbound integration.
 */
export interface Transform {
  key: string;
  name: string;
  description: string;
  /** Event types the transform acts on; a subscription using it should subscribe to these. */
  eventTypes: string[];
  apply: (q: Queryable, event: EventRow, config: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
}

const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null);

async function currentJob(q: Queryable, event: EventRow): Promise<JobView | null> {
  if (!event.job_id) return null;
  try {
    return jobView(await fetchJob(q, event.job_id));
  } catch {
    return null;
  }
}

/** Completed work, with approved time & materials, for invoicing and contractor pay. */
const billing: Transform = {
  key: 'billing.v1',
  name: 'Billing: completed work orders',
  description:
    'Sends `work_order.completed` when a job completes (or a workflow `send` action names this target), with its external references (for example the BSS order to activate) ' +
    'and its approved time & materials summed per code and company. Config: `jobTypes` (optional list) limits which jobs are sent.',
  eventTypes: ['job.completed', 'job.sent'],
  async apply(q, event, config) {
    if (event.type !== 'job.completed' && event.type !== 'job.sent') return null;
    const job = await currentJob(q, event);
    if (!job) return null;
    const only = strings(config.jobTypes);
    if (only && !only.includes(job.jobType)) return null;
    const { rows: lines } = await q.query<{ code: string; kind: string; unit: string; quantity: string; org_key: string | null; entries: number }>(
      `SELECT u.code, u.kind, u.unit, sum(u.quantity)::text AS quantity, o.key AS org_key, count(*)::int AS entries
       FROM usage_entries u LEFT JOIN orgs o ON o.id = u.org_id
       WHERE u.job_id = $1 AND u.status = 'approved'
       GROUP BY u.code, u.kind, u.unit, o.key ORDER BY o.key, u.code`,
      [job.id],
    );
    const { rows: pending } = await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM usage_entries WHERE job_id = $1 AND status = 'submitted'`,
      [job.id],
    );
    return {
      type: 'work_order.completed',
      eventId: event.id,
      workOrder: job.number,
      jobId: job.id,
      jobType: job.jobType,
      title: job.title,
      completedAt: job.closedAt ?? event.occurred_at.toISOString(),
      note: (event.data.note as string | null | undefined) ?? null,
      address: job.address,
      externalRefs: job.externalRefs,
      assignedOrgId: job.assignedOrgId,
      lines: lines.map((l) => ({ code: l.code, kind: l.kind, unit: l.unit, quantity: Number(l.quantity), company: l.org_key, entries: l.entries })),
      unreviewedEntries: pending[0]!.n,
    };
  },
};

/** Asks the 811 one-call center for a locate when a job goes on a locate hold. */
const onecall: Transform = {
  key: 'onecall.v1',
  name: '811 one-call: locate requests',
  description:
    'Sends `locate.requested` when a locate hold is added to a job (or a workflow `send` action names this target), with where and when digging will happen. ' +
    'The provider answers through its inbound integration (`ticket.created`, then `ticket.responded`), quoting `callbackRef`. ' +
    'Config: `holdTypes` (default ["locate_pending"]), `excavator` (company details sent with every request), `dateField` (custom field holding the dig date, default "scheduled_date").',
  eventTypes: ['hold.added', 'job.sent'],
  async apply(q, event, config) {
    const types = strings(config.holdTypes) ?? ['locate_pending'];
    let hold = event.data.hold as { id: string; type: string; reason: string | null } | undefined;
    if (event.type === 'job.sent') {
      // A workflow `send` action: request the locate for the job's open locate hold, if any.
      const { rows } = await q.query<{ id: string; type: string; reason: string | null }>(
        'SELECT id, type, reason FROM holds WHERE job_id = $1 AND cleared_at IS NULL AND type = ANY($2) ORDER BY created_at DESC LIMIT 1',
        [event.job_id, types],
      );
      hold = rows[0] ?? { id: '', type: types[0]!, reason: (event.data.note as string | null) ?? null };
    } else if (event.type !== 'hold.added' || !hold || !types.includes(hold.type)) {
      return null;
    }
    const job = await currentJob(q, event);
    if (!job || job.stage.category === 'done' || job.stage.category === 'cancelled') return null;
    const dateField = typeof config.dateField === 'string' ? config.dateField : 'scheduled_date';
    return {
      type: 'locate.requested',
      requestId: event.id,
      callbackRef: job.number,
      holdId: hold.id || null,
      workType: job.jobType,
      description: job.title,
      address: job.address,
      location: job.location,
      excavationDate: (job.customData[dateField] as string | undefined) ?? null,
      excavator: config.excavator ?? null,
      notes: hold.reason,
    };
  },
};

/** Alerts from workflow `notify` actions, for an SMS, email or chat gateway. */
const alert: Transform = {
  key: 'alert.v1',
  name: 'Alerts: SMS / email / chat gateway',
  description:
    'Sends `alert` with the message, urgency and job link when a workflow `notify` action names this target. ' +
    'The gateway decides who gets it (for example an on-call rota). Config: `baseUrl` (to build a job link).',
  eventTypes: ['job.notified'],
  async apply(q, event, config) {
    if (event.type !== 'job.notified') return null;
    const job = await currentJob(q, event);
    const base = typeof config.baseUrl === 'string' ? config.baseUrl.replace(/\/$/, '') : null;
    return {
      type: 'alert',
      eventId: event.id,
      message: event.data.message,
      urgent: event.data.urgent === true,
      audience: event.data.audience,
      job: job ? { id: job.id, number: job.number, title: job.title, stage: job.stage.name, address: job.address } : null,
      link: base && job ? `${base}/portal/#job=${job.id}` : null,
    };
  },
};

export const TRANSFORMS: Record<string, Transform> = Object.fromEntries([billing, onecall, alert].map((t) => [t.key, t]));
