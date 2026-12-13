import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import { errorResponses, FreeObject, Geometry, Key, Nullable, UpdateJobBody } from '../api/schemas.js';
import type { Ctx } from '../jobs/service.js';
import { RecordUsageBody, UpdateUsageBody } from '../usage/routes.js';
import { AddCommentBody } from '../comments/schemas.js';
import { applyCommands, COMMAND_TYPES, compilePayloadValidators, pull, type Command } from './service.js';

const DateTime = Type.String({ format: 'date-time' });

// Payload shapes mirror the REST endpoints each command stands for.
const payloadSchemas = {
  transition: Type.Object({ transition: Type.String({ minLength: 1 }), input: Type.Optional(FreeObject), comment: Type.Optional(Type.String()) }),
  updateJob: UpdateJobBody,
  updateTask: Type.Object({
    status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('in_progress'), Type.Literal('done'), Type.Literal('cancelled')])),
    assignee: Type.Optional(Nullable(Type.String())),
    description: Type.Optional(Nullable(Type.String())),
  }, { additionalProperties: false }),
  updateAssignment: Type.Object({
    status: Type.Optional(Type.Union([Type.Literal('scheduled'), Type.Literal('en_route'), Type.Literal('on_site'), Type.Literal('completed'), Type.Literal('cancelled')])),
    notes: Type.Optional(Nullable(Type.String())),
  }, { additionalProperties: false }),
  submitForm: Type.Object({
    templateKey: Key, templateVersion: Type.Optional(Type.Integer({ minimum: 1 })), data: FreeObject,
    capturedAt: Type.Optional(Nullable(DateTime)), location: Type.Optional(Nullable(Geometry)), clientSubmissionId: Type.Optional(Type.String()),
  }),
  addHold: Type.Object({ type: Type.String({ pattern: '^[a-z][a-z0-9_]*$' }), reason: Type.Optional(Nullable(Type.String())), expectedClearAt: Type.Optional(Nullable(DateTime)) }),
  clearHolds: Type.Object({ holdIds: Type.Optional(Type.Array(Type.String())), types: Type.Optional(Type.Array(Type.String())), note: Type.Optional(Nullable(Type.String())) }),
  recordUsage: RecordUsageBody,
  updateUsage: UpdateUsageBody,
  addComment: AddCommentBody,
};

const CommandResult = Type.Object({
  id: Type.String(),
  type: Type.String(),
  status: Type.String({ enum: ['applied', 'rejected'] }),
  duplicate: Type.Boolean({ description: 'True when this command id was already processed; the original result is returned' }),
  warnings: Type.Array(Type.String()),
  error: Type.Optional(Type.Object({ status: Type.Integer(), code: Type.String(), title: Type.String(), details: Type.Optional(FreeObject) })),
  job: Type.Optional(Type.Object({ id: Type.String(), version: Type.Integer(), stage: Type.String() })),
});

export async function syncRoutes(base: FastifyInstance) {
  const app = base.withTypeProvider<TypeBoxTypeProvider>();
  const validators = compilePayloadValidators(payloadSchemas);
  const tags = ['mobile sync'];

  app.get('/sync', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: "Pull: the caller's crew jobs with everything needed offline",
      description:
        'Start with cursor=0 for a full snapshot, then pass the returned `cursor` to get only jobs that changed. ' +
        'Drop any local job whose id is not in `jobIds`. Scope = jobs booked (non-cancelled) to crews the caller belongs to.',
      querystring: Type.Object({ cursor: Type.Optional(Type.Integer({ minimum: 0, default: 0 })) }),
      response: {
        200: Type.Object({
          cursor: Type.Integer(),
          full: Type.Boolean(),
          serverTime: DateTime,
          jobIds: Type.Array(Type.String()),
          jobs: Type.Array(Type.Object({
            job: FreeObject, tasks: Type.Array(FreeObject), openHolds: Type.Array(FreeObject), assignments: Type.Array(FreeObject),
            forms: Type.Array(FreeObject), attachments: Type.Array(FreeObject), usage: Type.Array(FreeObject),
            comments: Type.Array(FreeObject, { description: 'Job notes the caller may see, oldest first (deleted ones with a null body)' }),
          })),
          formTemplates: Type.Array(FreeObject),
          usageCodes: Type.Array(FreeObject),
        }),
        ...errorResponses(401, 403),
      },
    },
  }, async (req) => pull(app.db, req.principal!, req.query.cursor ?? 0));

  app.post('/sync/commands', {
    preHandler: app.requireScope('jobs:read'),
    schema: {
      tags, summary: 'Push: apply commands queued on a device while offline',
      description:
        'Commands run in order; each is applied at most once per `id` (retrying a batch is safe) and each gets its own result. ' +
        'Server rules win: a transition that is no longer valid is rejected with the reason. `updateJob` merges fields over the ' +
        'current job and warns if it changed since `baseVersion`. Attachments are uploaded separately via POST /jobs/{id}/attachments. ' +
        '`addComment` leaves a note (same payload as POST /jobs/{id}/comments); the command id is its clientCommentId unless one is given.',
      body: Type.Object({
        deviceId: Type.Optional(Type.String({ maxLength: 200 })),
        commands: Type.Array(Type.Object({
          id: Type.String({ minLength: 1, maxLength: 200, description: 'Device-generated unique id (e.g. a UUID)' }),
          type: Type.Union(COMMAND_TYPES.map((t) => Type.Literal(t))),
          jobId: Type.Optional(Type.String()),
          taskId: Type.Optional(Type.String()),
          assignmentId: Type.Optional(Type.String()),
          usageId: Type.Optional(Type.String()),
          baseVersion: Type.Optional(Type.Integer({ minimum: 1 })),
          payload: FreeObject,
          clientTime: Type.Optional(DateTime),
        }), { minItems: 1, maxItems: 100 }),
      }),
      response: { 200: Type.Object({ results: Type.Array(CommandResult) }), ...errorResponses(400, 401, 403) },
    },
  }, async (req: FastifyRequest<{ Body: { commands: Command[] } }>) => {
    const ctx: Ctx = { db: app.db, principal: req.principal!, requestId: req.id };
    return { results: await applyCommands(ctx, req.body.commands, validators) };
  });
}
