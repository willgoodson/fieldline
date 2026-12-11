import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, Nullable } from '../api/schemas.js';
import { badRequest } from '../lib/errors.js';
import * as reports from './reports.js';

const DateTime = Type.String({ format: 'date-time' });

function range(from?: string, to?: string, defaultDays = 30) {
  const end = to ? new Date(to) : new Date();
  const start = from ? new Date(from) : new Date(end.getTime() - defaultDays * 86_400_000);
  if (!(start < end)) throw badRequest('invalid_range', '`from` must be before `to`');
  if (end.getTime() - start.getTime() > 366 * 86_400_000) throw badRequest('invalid_range', 'range is limited to 366 days');
  return { from: start.toISOString(), to: end.toISOString() };
}

export async function slaRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ['reports'];
  const internalOnly = async (req: FastifyRequest) => reports.assertInternal(req.principal!);
  const internal = { preHandler: [app.requireScope('reports:read'), internalOnly] };

  app.get('/reports/sla', {
    ...internal,
    schema: {
      tags, summary: 'SLA performance of stage stints that ended in a period',
      description: 'Breach rate counts stages with an SLA. Working hours exclude time on hold. Default period: the last 30 days.',
      querystring: Type.Object({
        from: Type.Optional(DateTime), to: Type.Optional(DateTime),
        groupBy: Type.Optional(Type.Union([Type.Literal('department'), Type.Literal('stage'), Type.Literal('jobType')])),
        department: Type.Optional(Type.String()), jobType: Type.Optional(Type.String()),
      }),
      response: {
        200: Type.Object({
          from: Type.String(), to: Type.String(), groupBy: Type.String(),
          items: Type.Array(Type.Object({
            key: Type.String(), stints: Type.Integer(), withSla: Type.Integer(), breached: Type.Integer(), breachRate: Nullable(Type.Number()),
            medianWorkingHours: Nullable(Type.Number()), p90WorkingHours: Nullable(Type.Number()), avgHoursOnHold: Nullable(Type.Number()),
          })),
        }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req) => reports.slaSummary(app.db, { ...req.query, ...range(req.query.from, req.query.to) }));

  app.get('/reports/sla/at-risk', {
    ...internal,
    schema: {
      tags, summary: 'Open work that is overdue or due soon, most urgent first',
      description: 'Jobs on hold are listed after running ones, with their clock frozen.',
      querystring: Type.Object({
        withinHours: Type.Optional(Type.Number({ minimum: 0, maximum: 720, default: 4 })),
        department: Type.Optional(Type.String()), jobType: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
      }),
      response: {
        200: Type.Object({
          items: Type.Array(Type.Object({
            jobId: Type.String(), number: Type.String(), title: Type.String(), jobType: Type.String(), stage: Type.String(),
            department: Nullable(Type.String()), priority: Type.String(), slaDueAt: Type.String(), minutesLeft: Type.Integer(),
            overdue: Type.Boolean(), paused: Type.Boolean(), openHoldTypes: Type.Array(Type.String()), inStageSince: Type.String(),
          })),
        }),
        ...errorResponses(401, 403),
      },
    },
  }, async (req) => reports.atRisk(app.db, { ...req.query, withinHours: req.query.withinHours ?? 4 }));

  app.get('/reports/throughput', {
    ...internal,
    schema: {
      tags, summary: 'Jobs created, completed and cancelled per day or week',
      querystring: Type.Object({
        from: Type.Optional(DateTime), to: Type.Optional(DateTime),
        interval: Type.Optional(Type.Union([Type.Literal('day'), Type.Literal('week')])),
        jobType: Type.Optional(Type.String()),
      }),
      response: {
        200: Type.Object({
          interval: Type.String(),
          items: Type.Array(Type.Object({ bucket: Type.String(), jobType: Type.String(), created: Type.Integer(), completed: Type.Integer(), cancelled: Type.Integer() })),
        }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req) => reports.throughput(app.db, { ...range(req.query.from, req.query.to), interval: req.query.interval ?? 'day', jobType: req.query.jobType }));

  app.get('/jobs/:id/stage-history', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags: ['jobs'], summary: 'Every stint in a stage: when, how it ended, time on hold, and whether the SLA was breached',
      params: Type.Object({ id: Type.String() }),
      response: {
        200: Type.Object({
          items: Type.Array(Type.Object({
            stage: Type.String(), category: Type.String(), department: Nullable(Type.String()),
            enteredAt: Type.String(), exitedAt: Nullable(Type.String()), enteredBy: Nullable(Type.String()), exitedBy: Nullable(Type.String()),
            slaDueAt: Nullable(Type.String()), hoursOnHold: Type.Number(), breached: Nullable(Type.Boolean()),
          })),
        }),
        ...errorResponses(401, 403, 404),
      },
    },
  }, async (req) => reports.stageHistory(app.db, req.params.id, req.principal!));
}
