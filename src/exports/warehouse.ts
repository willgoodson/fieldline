import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import type { Queryable } from '../db/pool.js';
import { errorResponses } from '../api/schemas.js';
import { fetchJobsByIds, jobView } from '../jobs/repo.js';
import { assertInternal } from '../sla/reports.js';

/**
 * Incremental export for a data warehouse. The cursor is the event sequence,
 * the same one the change feed uses, so a page never misses a change however
 * transactions interleave. Each page returns the *current* rows of every job
 * touched by the events in it: load them as upserts (jobs by id, stage stints
 * by id, usage by id). Deleted usage entries keep their row with status `deleted`.
 */
export const DATASETS = ['events', 'jobs', 'stage_history', 'usage'] as const;
export type Dataset = (typeof DATASETS)[number];

export async function exportPage(q: Queryable, dataset: Dataset, after: number, limit: number) {
  const { rows: events } = await q.query<Record<string, unknown> & { seq: string; job_id: string | null }>(
    dataset === 'events'
      ? 'SELECT seq, id, type, subject, job_id, actor, request_id, data, occurred_at FROM events WHERE seq > $1 ORDER BY seq LIMIT $2'
      : 'SELECT seq, job_id FROM events WHERE seq > $1 ORDER BY seq LIMIT $2',
    [after, limit],
  );
  const nextCursor = events.length ? Number(events.at(-1)!.seq) : after;
  const hasMore = events.length === limit;
  if (dataset === 'events') {
    return { nextCursor, hasMore, rows: events.map((e) => ({ ...e, seq: Number(e.seq) })) };
  }
  const jobIds = [...new Set(events.map((e) => e.job_id).filter((id): id is string => !!id))];
  if (!jobIds.length) return { nextCursor, hasMore, rows: [] };

  if (dataset === 'jobs') {
    return { nextCursor, hasMore, rows: (await fetchJobsByIds(q, jobIds)).map(jobView) };
  }
  if (dataset === 'stage_history') {
    const { rows } = await q.query(
      `SELECT h.id, h.job_id, w.key AS workflow_key, w.version AS workflow_version, h.stage, h.category, h.department, h.entered_at, h.exited_at,
              h.entered_by, h.exited_by, h.sla_due_at, h.paused_seconds, h.breached
       FROM job_stage_history h JOIN workflows w ON w.id = h.workflow_id WHERE h.job_id = ANY($1) ORDER BY h.id`,
      [jobIds],
    );
    return { nextCursor, hasMore, rows: rows.map((r) => ({ ...r, id: Number(r.id) })) };
  }
  const { rows } = await q.query(
    `SELECT u.id, u.job_id, j.number AS job_number, j.job_type, u.org_id, o.key AS org_key, u.crew_id, u.code, u.kind, u.unit,
            u.quantity::float8 AS quantity, u.work_date::text AS work_date, u.worker, u.status, u.stage, u.submitted_by, u.submitted_at,
            u.reviewed_by, u.reviewed_at, u.review_note, u.updated_at
     FROM usage_entries u JOIN jobs j ON j.id = u.job_id LEFT JOIN orgs o ON o.id = u.org_id
     WHERE u.job_id = ANY($1) ORDER BY u.id`,
    [jobIds],
  );
  return { nextCursor, hasMore, rows };
}

export async function exportRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  app.get('/exports/:dataset', {
    preHandler: [app.requireScope('reports:read'), async (req: FastifyRequest) => assertInternal(req.principal!)],
    schema: {
      tags: ['reports'],
      summary: 'Incremental warehouse export as NDJSON',
      description:
        'One JSON object per line. Start with `after=0` and pass the `x-next-cursor` response header as `after` next time; ' +
        '`x-has-more: true` means call again now. The cursor is the event sequence, so nothing is missed. ' +
        '`jobs`, `stage_history` and `usage` return the current rows of every job changed in the page: load them as upserts by `id`.',
      params: Type.Object({ dataset: Type.Union(DATASETS.map((d) => Type.Literal(d))) }),
      querystring: Type.Object({
        after: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000, default: 2000, description: 'Events scanned per page' })),
      }),
      produces: ['application/x-ndjson'],
      response: { 200: Type.String({ description: 'NDJSON' }), ...errorResponses(401, 403) },
    },
  }, async (req, reply) => {
    const page = await exportPage(app.db, req.params.dataset, req.query.after ?? 0, req.query.limit ?? 2000);
    return reply
      .header('x-next-cursor', String(page.nextCursor))
      .header('x-has-more', String(page.hasMore))
      .type('application/x-ndjson')
      .send(page.rows.map((r) => JSON.stringify(r)).join('\n') + (page.rows.length ? '\n' : ''));
  });
}
