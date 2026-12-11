import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, FreeObject, IfMatchHeader, Job, Key, Nullable } from '../api/schemas.js';
import { preconditionRequired } from '../lib/errors.js';
import { actorOf } from '../auth/principal.js';
import { etag, parseIfMatch } from '../jobs/routes.js';
import type { Ctx } from '../jobs/service.js';
import * as svc from './service.js';
import { myWork } from './my-work.js';
import { applyRoute, suggestRoute } from './route.js';

const DateTime = Type.String({ format: 'date-time' });

const Crew = Type.Object({
  id: Type.String(),
  key: Type.String(),
  name: Type.String(),
  orgId: Type.String(),
  department: Nullable(Type.String()),
  active: Type.Boolean(),
  members: Type.Array(Type.Object({ clientId: Type.String(), name: Type.String(), isLead: Type.Boolean() })),
  createdAt: DateTime,
});

const AssignmentStatus = Type.Union([
  Type.Literal('scheduled'), Type.Literal('en_route'), Type.Literal('on_site'), Type.Literal('completed'), Type.Literal('cancelled'),
]);

const Assignment = Type.Object({
  id: Type.String(),
  jobId: Type.String(),
  crewId: Type.String(),
  windowStart: DateTime,
  windowEnd: DateTime,
  estimatedMinutes: Nullable(Type.Integer()),
  status: Type.String(),
  notes: Nullable(Type.String()),
  createdBy: Type.String(),
  version: Type.Integer(),
  createdAt: DateTime,
  updatedAt: DateTime,
});

const Conflict = Type.Object({ assignmentId: Type.String(), jobId: Type.String(), jobNumber: Type.String(), windowStart: DateTime, windowEnd: DateTime });
const AssignmentResult = Type.Object({ assignment: Assignment, conflicts: Type.Array(Conflict, { description: 'Overlapping bookings of the same crew (warning only)' }) });

export async function schedulingRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const ctx = (req: FastifyRequest): Ctx => ({ db: app.db, principal: req.principal!, requestId: req.id });
  const who = (req: FastifyRequest) => ({ actor: actorOf(req.principal!), requestId: req.id });
  const read = { preHandler: app.requireScope('jobs:read') };
  const write = { preHandler: app.requireScope('jobs:write') };
  const config = { preHandler: app.requireScope('admin:config') };
  const tags = ['scheduling'];

  // --- Crews ----------------------------------------------------------------

  app.get('/crews', {
    ...read,
    schema: {
      tags, summary: 'List crews (contractors see their own org only)',
      querystring: Type.Object({ department: Type.Optional(Type.String()), active: Type.Optional(Type.Boolean()) }),
      response: { 200: Type.Object({ items: Type.Array(Crew) }) },
    },
  }, async (req) => ({ items: (await svc.listCrews(app.db, req.principal!, req.query)).map(svc.crewView) }));

  app.get('/crews/:id', {
    ...read,
    schema: { tags, summary: 'Get a crew', params: Type.Object({ id: Type.String() }), response: { 200: Crew, ...errorResponses(404) } },
  }, async (req) => svc.crewView(await svc.getCrew(app.db, req.params.id, req.principal!)));

  app.post('/crews', {
    ...config,
    schema: {
      tags, summary: 'Create a crew',
      body: Type.Object({ key: Type.String({ pattern: '^[a-z][a-z0-9_-]*$' }), name: Type.String({ minLength: 1 }), orgId: Type.String(), department: Type.Optional(Nullable(Key)) }),
      response: { 201: Crew, ...errorResponses(400, 401, 403, 409, 422) },
    },
  }, async (req, reply) => reply.code(201).send(svc.crewView(await svc.createCrew(app.db, req.body, who(req)))));

  app.patch('/crews/:id', {
    ...config,
    schema: {
      tags, summary: 'Update a crew', params: Type.Object({ id: Type.String() }),
      body: Type.Object({ name: Type.Optional(Type.String()), department: Type.Optional(Nullable(Key)), active: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
      response: { 200: Crew, ...errorResponses(401, 403, 404, 409, 422) },
    },
  }, async (req) => svc.crewView(await svc.updateCrew(app.db, req.params.id, req.body, who(req))));

  app.put('/crews/:id/members/:clientId', {
    ...config,
    schema: {
      tags, summary: 'Add (or update) a crew member', params: Type.Object({ id: Type.String(), clientId: Type.String() }),
      body: Type.Object({ isLead: Type.Optional(Type.Boolean()) }),
      response: { 200: Crew, ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req) => svc.crewView(await svc.setCrewMember(app.db, req.params.id, req.params.clientId, req.body?.isLead ?? false, who(req))));

  app.delete('/crews/:id/members/:clientId', {
    ...config,
    schema: { tags, summary: 'Remove a crew member', params: Type.Object({ id: Type.String(), clientId: Type.String() }), response: { 200: Crew, ...errorResponses(401, 403, 404) } },
  }, async (req) => svc.crewView(await svc.removeCrewMember(app.db, req.params.id, req.params.clientId, who(req))));

  // --- Assignments ----------------------------------------------------------

  app.get('/jobs/:id/assignments', {
    ...read,
    schema: { tags, summary: "A job's crew bookings", params: Type.Object({ id: Type.String() }), response: { 200: Type.Object({ items: Type.Array(Assignment) }), ...errorResponses(401, 403, 404) } },
  }, async (req) => ({ items: (await svc.listJobAssignments(app.db, req.params.id, req.principal!)).map(svc.assignmentView) }));

  app.post('/jobs/:id/assignments', {
    ...write,
    schema: {
      tags, summary: 'Book a crew onto a job for a time window',
      description: "Sets the job's assigned org to the crew's org (so contractor crews can see it). Overlapping bookings are returned as `conflicts` but not refused.",
      params: Type.Object({ id: Type.String() }),
      body: Type.Object({
        crewId: Type.String(),
        windowStart: DateTime,
        windowEnd: DateTime,
        estimatedMinutes: Type.Optional(Nullable(Type.Integer({ minimum: 1 }))),
        notes: Type.Optional(Nullable(Type.String())),
        reassignOrg: Type.Optional(Type.Boolean()),
      }),
      response: { 201: AssignmentResult, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req, reply) => {
    const { assignment, conflicts } = await svc.createAssignment(ctx(req), req.params.id, req.body);
    return reply.code(201).header('etag', etag(assignment.version)).send({ assignment: svc.assignmentView(assignment), conflicts });
  });

  app.get('/assignments/:id', {
    ...read,
    schema: { tags, summary: 'Get an assignment', params: Type.Object({ id: Type.String() }), response: { 200: Assignment, ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    const a = await svc.getAssignment(app.db, req.params.id, req.principal!);
    return reply.header('etag', etag(a.version)).send(svc.assignmentView(a));
  });

  app.patch('/assignments/:id', {
    ...write,
    schema: {
      tags, summary: 'Reschedule, re-crew or report progress on an assignment (requires If-Match)',
      description: 'Crew members may only change `status` (scheduled → en_route → on_site → completed) and `notes`.',
      params: Type.Object({ id: Type.String() }), headers: IfMatchHeader,
      body: Type.Object({
        crewId: Type.Optional(Type.String()),
        windowStart: Type.Optional(DateTime),
        windowEnd: Type.Optional(DateTime),
        estimatedMinutes: Type.Optional(Nullable(Type.Integer({ minimum: 1 }))),
        status: Type.Optional(AssignmentStatus),
        notes: Type.Optional(Nullable(Type.String())),
        reassignOrg: Type.Optional(Type.Boolean({ description: 'With crewId: move the job to the new crew\'s org when it differs (otherwise 409 org_mismatch)' })),
      }, { additionalProperties: false }),
      response: { 200: AssignmentResult, ...errorResponses(400, 401, 403, 404, 409, 412, 428) },
    },
  }, async (req, reply) => {
    const expected = parseIfMatch(req.headers['if-match']);
    if (expected === undefined) throw preconditionRequired('PATCH requires an If-Match header with the assignment ETag');
    const { assignment, conflicts } = await svc.updateAssignment(ctx(req), req.params.id, req.body, expected);
    return reply.header('etag', etag(assignment.version)).send({ assignment: svc.assignmentView(assignment), conflicts });
  });

  // --- Dispatch board -------------------------------------------------------

  app.get('/schedule', {
    ...read,
    schema: {
      tags, summary: 'Dispatch board: crew bookings overlapping a time range (default: today + 7 days, max 31)',
      querystring: Type.Object({
        from: Type.Optional(DateTime), to: Type.Optional(DateTime), crewId: Type.Optional(Type.String()),
        department: Type.Optional(Type.String()), includeCancelled: Type.Optional(Type.Boolean()),
      }),
      response: {
        200: Type.Object({
          from: DateTime,
          to: DateTime,
          items: Type.Array(Type.Object({ ...Assignment.properties, crew: FreeObject, job: FreeObject })),
        }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req) => svc.schedule(app.db, req.principal!, req.query));

  app.get('/me/work', {
    ...read,
    schema: {
      tags, summary: "A field user's work: their crews, those crews' bookings (default: yesterday + 9 days) and other open jobs for their departments or company",
      querystring: Type.Object({ from: Type.Optional(DateTime), to: Type.Optional(DateTime) }),
      response: {
        200: Type.Object({
          from: DateTime,
          to: DateTime,
          crews: Type.Array(Type.Object({
            id: Type.String(), key: Type.String(), name: Type.String(), orgId: Type.String(), department: Nullable(Type.String()), isLead: Type.Boolean(),
          })),
          bookings: Type.Array(Type.Object({ ...Assignment.properties, crew: Type.Object({ id: Type.String(), key: Type.String(), name: Type.String() }), job: Job })),
          openJobs: Type.Array(Job),
        }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req) => myWork(app.db, req.principal!, req.query));

  const RouteQuery = Type.Object({
    from: DateTime, to: DateTime,
    startLat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })), startLon: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  });
  const RouteStop = Type.Object({
    position: Type.Integer(), assignmentId: Type.String(), jobId: Type.String(), number: Type.String(), title: Type.String(), status: Type.String(),
    windowStart: DateTime, windowEnd: DateTime, location: Nullable(Type.Object({ lat: Type.Number(), lon: Type.Number() })), legKm: Nullable(Type.Number()),
  });
  const Route = Type.Object({
    crewId: Type.String(), from: DateTime, to: DateTime, distance: Type.String(),
    current: Type.Object({ km: Type.Number(), stops: Type.Array(RouteStop) }),
    suggested: Type.Object({ km: Type.Number(), stops: Type.Array(RouteStop) }),
    savedKm: Type.Number(), changed: Type.Boolean(), unlocated: Type.Array(Type.String()),
  });

  app.get('/crews/:id/route', {
    ...read,
    schema: {
      tags, summary: "Suggest an order for a crew's day that cuts travel",
      description: 'Covers bookings starting in [from, to), at most 48 hours. Bookings already under way stay first, bookings with no location go last, and the rest are ordered by straight-line distance (nearest neighbour + 2-opt). Pass startLat/startLon to start from a depot.',
      params: Type.Object({ id: Type.String() }),
      querystring: RouteQuery,
      response: { 200: Route, ...errorResponses(400, 401, 403, 404) },
    },
  }, async (req) => suggestRoute(app.db, req.principal!, req.params.id, req.query));

  app.post('/crews/:id/route/apply', {
    ...write,
    schema: {
      tags, summary: "Re-time a crew's scheduled bookings for the day into a new order",
      description: 'Pass `order` as the suggested route lists it, with exactly the scheduled bookings. Each booking keeps its length and never starts earlier than the slot it moves into. Every move is a normal booking change in the job history.',
      params: Type.Object({ id: Type.String() }),
      body: Type.Object({ ...RouteQuery.properties, order: Type.Array(Type.String(), { minItems: 1 }) }),
      response: { 200: Type.Object({ moved: Type.Integer(), route: Route }), ...errorResponses(400, 401, 403, 404, 409, 412) },
    },
  }, async (req) => applyRoute({ db: app.db, principal: req.principal!, requestId: req.id }, req.params.id, req.body));
}
