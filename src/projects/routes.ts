import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, Nullable } from '../api/schemas.js';
import type { Ctx } from '../jobs/service.js';
import * as svc from './service.js';

const Dependency = Type.Object({
  jobId: Type.String(),
  number: Type.String(),
  title: Nullable(Type.String({ description: 'Null when the job belongs to another organization' })),
  jobType: Type.String(),
  stage: Nullable(Type.String()),
  category: Type.String(),
  department: Nullable(Type.String()),
  satisfied: Type.Boolean({ description: 'The job is done. A cancelled dependency is never satisfied.' }),
  note: Nullable(Type.String()),
  createdAt: Type.String({ format: 'date-time' }),
});

const Dependencies = Type.Object({
  dependsOn: Type.Array(Dependency, { description: 'Jobs that must be done before this one can proceed' }),
  blocking: Type.Array(Dependency, { description: 'Jobs waiting on this one' }),
  ready: Type.Boolean({ description: 'Every dependency is satisfied' }),
});

const CategoryCounts = Type.Object({ open: Type.Integer(), active: Type.Integer(), done: Type.Integer(), cancelled: Type.Integer() });

const Rollup = Type.Object({
  jobId: Type.String(),
  number: Type.String(),
  title: Type.String(),
  stage: Type.String(),
  children: Type.Object({
    total: Type.Integer(),
    open: Type.Integer(),
    active: Type.Integer(),
    done: Type.Integer(),
    cancelled: Type.Integer(),
    percentComplete: Type.Integer({ description: 'Done children over children that are not cancelled' }),
    byDepartment: Type.Record(Type.String(), CategoryCounts, { description: 'Keyed by the department owning each child\'s current stage' }),
    byJobType: Type.Record(Type.String(), Type.Object({ total: Type.Integer(), done: Type.Integer() })),
  }),
  items: Type.Array(Type.Object({
    id: Type.String(),
    number: Type.String(),
    title: Type.String(),
    jobType: Type.String(),
    stage: Type.String(),
    category: Type.String(),
    department: Nullable(Type.String()),
    openHolds: Type.Integer(),
    waitingOn: Type.Array(Type.String(), { description: 'Numbers of unfinished jobs this child depends on' }),
    overdue: Type.Boolean(),
  })),
  usage: Type.Array(Type.Object({
    code: Type.String(), kind: Type.String(), unit: Type.String(), status: Type.String(), quantity: Type.Number(), entries: Type.Integer(),
  }), { description: 'Time & materials on the project and its children, totalled by code and review status' }),
});

export async function projectRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const ctx = (req: FastifyRequest): Ctx => ({ db: app.db, principal: req.principal!, requestId: req.id });
  const tags = ['projects'];

  app.get('/jobs/:id/dependencies', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: 'What this job waits on, and what waits on it',
      params: Type.Object({ id: Type.String() }),
      response: { 200: Dependencies, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => svc.listDependencies(app.db, req.params.id, req.principal!));

  app.put('/jobs/:id/dependencies/:dependsOnId', {
    preHandler: app.requireScope('jobs:write'),
    // The body is optional: treat a bodyless PUT as an empty object.
    preValidation: async (req) => { req.body ??= {}; },
    schema: {
      tags, summary: 'Make this job wait for another job to be done',
      description: 'Idempotent. Cycles are rejected. Use the `dependenciesComplete` guard in a workflow to enforce the wait.',
      params: Type.Object({ id: Type.String(), dependsOnId: Type.String() }),
      body: Type.Object({ note: Type.Optional(Nullable(Type.String({ maxLength: 500 }))) }),
      response: { 200: Dependencies, 201: Dependencies, ...errorResponses(401, 403, 404, 422) },
    },
  }, async (req, reply) => {
    const { created, dependencies } = await svc.addDependency(ctx(req), req.params.id, req.params.dependsOnId, req.body.note ?? null);
    return reply.code(created ? 201 : 200).send(dependencies);
  });

  app.delete('/jobs/:id/dependencies/:dependsOnId', {
    preHandler: app.requireScope('jobs:write'),
    schema: {
      tags, summary: 'Remove a dependency',
      params: Type.Object({ id: Type.String(), dependsOnId: Type.String() }),
      response: { 204: Type.Null(), ...errorResponses(401, 403, 404) },
    },
  }, async (req, reply) => {
    await svc.removeDependency(ctx(req), req.params.id, req.params.dependsOnId);
    return reply.code(204).send(null);
  });

  app.get('/jobs/:id/rollup', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: 'Project progress over a parent job\'s children',
      description: 'Counts by category, department and job type; which children are blocked and by what; time & material totals.',
      params: Type.Object({ id: Type.String() }),
      response: { 200: Rollup, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => svc.rollup(app.db, req.params.id, req.principal!));
}
