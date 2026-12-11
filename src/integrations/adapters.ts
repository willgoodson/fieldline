import type { Queryable } from '../db/pool.js';
import { ApiError, unprocessable } from '../lib/errors.js';
import { findJobIdByExternalRef, fetchJob, listTasks } from '../jobs/repo.js';
import { getJobType } from '../jobs/job-types.js';
import * as jobs from '../jobs/service.js';
import type { Ctx } from '../jobs/service.js';

/**
 * Inbound adapters translate one external system's messages into ordinary JMS
 * commands, run as the integration's own API client. They hold no special
 * powers: every change goes through the same services, guards and events as
 * any other caller. Each handler is idempotent, because senders retry.
 */
export interface Outcome {
  status: 'processed' | 'ignored';
  jobId?: string | null;
  result: Record<string, unknown>;
}

export interface AdapterContext {
  ctx: Ctx;
  integration: string;
  config: Record<string, unknown>;
}

export interface Adapter {
  key: string;
  name: string;
  description: string;
  messages: { type: string; description: string }[];
  /** Config keys the adapter understands, with their defaults, for the admin page. */
  configDefaults: Record<string, unknown>;
  handle: (a: AdapterContext, type: string, data: Record<string, unknown>) => Promise<Outcome>;
}

// --- small payload helpers --------------------------------------------------

function str(data: Record<string, unknown>, field: string): string;
function str(data: Record<string, unknown>, field: string, optional: true): string | undefined;
function str(data: Record<string, unknown>, field: string, optional = false): string | undefined {
  const v = data[field];
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw unprocessable('invalid_message', `data.${field} is required`);
  }
  if (typeof v !== 'string' || !v.trim()) throw unprocessable('invalid_message', `data.${field} must be a non-empty string`);
  return v;
}

function obj(data: Record<string, unknown>, field: string, optional = false): Record<string, unknown> | undefined {
  const v = data[field];
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw unprocessable('invalid_message', `data.${field} is required`);
  }
  if (typeof v !== 'object' || Array.isArray(v)) throw unprocessable('invalid_message', `data.${field} must be an object`);
  return v as Record<string, unknown>;
}

const cfg = <T>(config: Record<string, unknown>, key: string, fallback: T): T => (config[key] ?? fallback) as T;

const ignored = (reason: string, jobId: string | null = null): Outcome => ({ status: 'ignored', jobId, result: { reason } });

async function jobByRef(q: Queryable, ref: string): Promise<string | null> {
  const { rows } = await q.query<{ id: string }>('SELECT id FROM jobs WHERE number = $1 OR id = $1', [ref]);
  return rows[0]?.id ?? null;
}

/** Runs a step whose refusal (guards, closed job) is an expected answer, not a failure. */
async function attempt<T>(step: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }> {
  try {
    return { ok: true, value: await step() };
  } catch (err) {
    if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
      const failures = (err.details?.failures as { message: string }[] | undefined)?.map((f) => f.message);
      return { ok: false, code: err.code, message: failures?.length ? failures.join('; ') : err.message };
    }
    throw err;
  }
}

// --- BSS: service orders -----------------------------------------------------

const bss: Adapter = {
  key: 'bss',
  name: 'BSS / CRM service orders',
  description:
    'Turns service orders into field jobs, linked as `bss:<orderId>`. Updates change the job; cancellations cancel it. ' +
    'Customer details stay in the BSS: the job keeps the account id, not the customer\'s name or phone.',
  messages: [
    { type: 'service_order.created', description: 'New order: creates the job (or updates it if it already exists).' },
    { type: 'service_order.updated', description: 'Changed order: updates address, location, tier or install method.' },
    { type: 'service_order.cancelled', description: 'Cancelled order: cancels the job if it is still open.' },
  ],
  configDefaults: {
    jobTypes: { install: 'drop_install' },
    system: 'bss',
    customFields: { serviceTier: 'service_tier', installMethod: 'install_method' },
    cancelTransition: 'cancel',
    cancelReasonField: 'cancel_reason',
  },
  async handle({ ctx, config }, type, data) {
    const system = cfg(config, 'system', 'bss');
    const orderId = str(data, 'orderId');

    if (type === 'service_order.cancelled') {
      const jobId = await findJobIdByExternalRef(ctx.db, system, orderId);
      if (!jobId) return ignored(`no job for order ${orderId}`);
      const job = await fetchJob(ctx.db, jobId);
      if (job.stage_category === 'done' || job.stage_category === 'cancelled') return ignored(`job is already ${job.stage_category}`, jobId);
      const reason = str(data, 'reason', true) ?? 'no reason given';
      const done = await jobs.transitionJob(ctx, jobId, {
        transition: cfg(config, 'cancelTransition', 'cancel'),
        input: { [cfg(config, 'cancelReasonField', 'cancel_reason')]: `Cancelled in BSS: ${reason}` },
      });
      return { status: 'processed', jobId, result: { action: 'cancelled', number: done.number } };
    }

    if (type !== 'service_order.created' && type !== 'service_order.updated') return ignored(`unhandled message type '${type}'`);
    const orderType = str(data, 'orderType');
    const jobType = cfg<Record<string, string>>(config, 'jobTypes', { install: 'drop_install' })[orderType];
    if (!jobType) return ignored(`order type '${orderType}' is not field work`);
    const address = obj(data, 'address');
    const customData: Record<string, unknown> = {};
    for (const [from, to] of Object.entries(cfg<Record<string, string>>(config, 'customFields', {}))) {
      if (data[from] !== undefined) customData[to] = data[from];
    }
    const line1 = typeof address!.line1 === 'string' ? address!.line1 : orderId;
    const r = await attempt(() => jobs.upsertByExternalRef(ctx, { system, externalId: orderId }, {
      jobType,
      title: `${orderType === 'install' ? 'Drop install' : orderType} – ${line1}`,
      address,
      location: data.location ?? undefined,
      description: str(data, 'notes', true),
      customData: Object.keys(customData).length ? customData : undefined,
      snapshot: { accountId: data.accountId ?? null, orderType, requestedDate: data.requestedDate ?? null, status: data.status ?? 'open' },
    }));
    if (!r.ok) {
      if (r.code === 'job_closed') return ignored('the job is closed; order changes no longer apply');
      throw unprocessable(r.code, r.message);
    }
    return { status: 'processed', jobId: r.value.job.id, result: { action: r.value.created ? 'created' : 'updated', number: r.value.job.number } };
  },
};

// --- 811 one-call: locate tickets --------------------------------------------

const onecall: Adapter = {
  key: 'onecall',
  name: '811 one-call center',
  description:
    'Answers to locate requests sent by the `onecall.v1` webhook transform. `ticket.created` links the ticket to the job and completes the ' +
    'request task. `ticket.responded` records each utility\'s answer. When every utility has marked or cleared, the locate hold is cleared ' +
    'and the job moves on if its workflow allows. A conflict creates a task for the locates department.',
  messages: [
    { type: 'ticket.created', description: 'The center accepted a request: data.ticketNumber, data.callbackRef (the job number), data.dueAt.' },
    { type: 'ticket.responded', description: 'Utility answers: data.ticketNumber, data.responses [{ utility, status: marked | clear | conflict | pending }].' },
  ],
  configDefaults: {
    system: 'onecall',
    holdType: 'locate_pending',
    ticketField: 'locate_ticket_number',
    requestTaskTitle: 'Submit 811 locate request',
    readyTransition: 'locates_complete',
    conflictDepartment: 'locates',
  },
  async handle({ ctx, config }, type, data) {
    const system = cfg(config, 'system', 'onecall');
    const ticket = str(data, 'ticketNumber');

    if (type === 'ticket.created') {
      const ref = str(data, 'callbackRef');
      const jobId = await jobByRef(ctx.db, ref);
      if (!jobId) return ignored(`no job '${ref}'`);
      await jobs.linkExternalRef(ctx, jobId, { system, externalId: ticket, snapshot: { status: 'open', dueAt: data.dueAt ?? null, responses: [] } });
      const done: string[] = [];
      const field = cfg<string | null>(config, 'ticketField', null);
      if (field) {
        const job = await fetchJob(ctx.db, jobId);
        const schema = (await getJobType(ctx.db, job.job_type)).custom_field_schema as { properties?: Record<string, unknown> };
        if (schema.properties?.[field] && job.custom_data[field] !== ticket) {
          const r = await attempt(() => jobs.updateJob(ctx, jobId, { customData: { [field]: ticket } }));
          if (r.ok) done.push(`recorded ${field}`);
        }
      }
      const title = cfg(config, 'requestTaskTitle', 'Submit 811 locate request');
      for (const t of await listTasks(ctx.db, jobId)) {
        if (t.title === title && (t.status === 'open' || t.status === 'in_progress')) {
          await jobs.updateTask(ctx, t.id, { status: 'done' });
          done.push('completed request task');
        }
      }
      return { status: 'processed', jobId, result: { action: 'ticket_linked', ticket, done } };
    }

    if (type !== 'ticket.responded') return ignored(`unhandled message type '${type}'`);
    const responses = data.responses;
    if (!Array.isArray(responses) || !responses.length) throw unprocessable('invalid_message', 'data.responses must be a non-empty array');
    const answers = responses.map((r: { utility?: unknown; status?: unknown }) => ({ utility: String(r.utility ?? 'unknown'), status: String(r.status ?? 'pending') }));
    const conflicts = answers.filter((a) => a.status === 'conflict').map((a) => a.utility);
    const waiting = answers.filter((a) => !['marked', 'clear', 'conflict'].includes(a.status)).map((a) => a.utility);
    const status = conflicts.length ? 'conflict' : waiting.length ? 'waiting' : 'complete';
    const job = await jobs.refreshExternalSnapshot(ctx, system, ticket, { status, dueAt: data.dueAt ?? null, responses: answers });
    if (!job) return ignored(`ticket ${ticket} is not linked to a job`);
    if (job.stage_category === 'done' || job.stage_category === 'cancelled') return ignored(`job is ${job.stage_category}`, job.id);

    if (conflicts.length) {
      const title = `Resolve 811 conflict on ticket ${ticket}: ${conflicts.join(', ')}`;
      const open = (await listTasks(ctx.db, job.id)).some((t) => t.title === title && t.status !== 'done' && t.status !== 'cancelled');
      if (!open) await jobs.createTask(ctx, job.id, { department: cfg(config, 'conflictDepartment', 'locates'), title });
      return { status: 'processed', jobId: job.id, result: { action: 'conflict', conflicts } };
    }
    if (waiting.length) return { status: 'processed', jobId: job.id, result: { action: 'waiting', waitingOn: waiting } };

    const marks = answers.map((a) => `${a.utility} ${a.status}`).join(', ');
    const cleared = await attempt(() => jobs.clearHolds(ctx, job.id, { types: [cfg(config, 'holdType', 'locate_pending')], note: `811 ticket ${ticket}: ${marks}` }));
    const result: Record<string, unknown> = { action: 'locates_complete', holdCleared: cleared.ok };
    const next = cfg<string | null>(config, 'readyTransition', null);
    if (next) {
      const moved = await attempt(() => jobs.transitionJob(ctx, job.id, { transition: next, comment: `811 ticket ${ticket} complete` }));
      result.transition = moved.ok ? { key: next, to: moved.value.stage } : { key: next, notTaken: moved.message };
    }
    return { status: 'processed', jobId: job.id, result };
  },
};

// --- GIS: network features -----------------------------------------------------

const gis: Adapter = {
  key: 'gis',
  name: 'GIS network features',
  description:
    'Keeps the cached copy of linked GIS features (`gis:<layer>/<featureId>`) current. A retired feature puts an open job on hold, ' +
    'because the design it was planned against has changed.',
  messages: [
    { type: 'feature.updated', description: 'data.layer, data.featureId, data.attributes, optional data.geometry.' },
    { type: 'feature.retired', description: 'data.layer, data.featureId, optional data.reason: holds open jobs linked to it.' },
  ],
  configDefaults: { system: 'gis', retiredHoldType: 'design_change' },
  async handle({ ctx, config }, type, data) {
    const system = cfg(config, 'system', 'gis');
    const externalId = `${str(data, 'layer')}/${str(data, 'featureId')}`;
    if (type === 'feature.updated') {
      const job = await jobs.refreshExternalSnapshot(ctx, system, externalId, {
        layer: data.layer, attributes: obj(data, 'attributes', true) ?? {}, geometry: data.geometry ?? null, retired: false,
      });
      return job ? { status: 'processed', jobId: job.id, result: { action: 'snapshot_refreshed', feature: externalId } } : ignored(`no job linked to ${externalId}`);
    }
    if (type !== 'feature.retired') return ignored(`unhandled message type '${type}'`);
    const reason = str(data, 'reason', true) ?? 'retired in GIS';
    const job = await jobs.refreshExternalSnapshot(ctx, system, externalId, { layer: data.layer, retired: true, reason });
    if (!job) return ignored(`no job linked to ${externalId}`);
    if (job.stage_category === 'done' || job.stage_category === 'cancelled') return ignored(`job is ${job.stage_category}`, job.id);
    const holdType = cfg(config, 'retiredHoldType', 'design_change');
    if (job.open_hold_types.includes(holdType)) return { status: 'processed', jobId: job.id, result: { action: 'already_on_hold' } };
    await jobs.addHold(ctx, job.id, { type: holdType, reason: `GIS feature ${externalId} retired: ${reason}`, ownerDepartment: 'engineering' });
    return { status: 'processed', jobId: job.id, result: { action: 'hold_added', holdType } };
  },
};

export const ADAPTERS: Record<string, Adapter> = Object.fromEntries([bss, onecall, gis].map((a) => [a.key, a]));
