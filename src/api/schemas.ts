import Type, { type TSchema } from 'typebox';

/** Shared API schemas. They validate requests, shape responses and generate the OpenAPI document. */

export const Nullable = <T extends TSchema>(t: T) => Type.Union([t, Type.Null()]);
export const FreeObject = Type.Unsafe<Record<string, unknown>>({ type: 'object', additionalProperties: true });
const DateTime = Type.String({ format: 'date-time' });

export const Problem = Type.Object(
  {
    type: Type.String(),
    title: Type.String(),
    status: Type.Integer(),
    code: Type.String(),
    detail: Type.Optional(Type.String()),
    details: Type.Optional(FreeObject),
  },
  { description: 'RFC 9457 problem details' },
);

export const PriorityT = Type.Union([Type.Literal('emergency'), Type.Literal('high'), Type.Literal('normal'), Type.Literal('low')]);
export const Key = Type.String({ pattern: '^[a-z][a-z0-9_]*$', maxLength: 64 });

export const Geometry = Type.Object(
  {
    type: Type.Union([
      Type.Literal('Point'), Type.Literal('LineString'), Type.Literal('Polygon'),
      Type.Literal('MultiPoint'), Type.Literal('MultiLineString'), Type.Literal('MultiPolygon'),
    ]),
    coordinates: Type.Array(Type.Unknown()),
  },
  { description: 'GeoJSON geometry in WGS84, [longitude, latitude] order', additionalProperties: true },
);

export const ExternalRefInput = Type.Object({
  system: Type.String({ pattern: '^[a-z][a-z0-9_-]*$', description: 'Source system, e.g. bss, gis, one_call, noc' }),
  externalId: Type.String({ minLength: 1, maxLength: 200 }),
  snapshot: Type.Optional(Type.Unknown({ description: 'Cached copy of the external record' })),
});

export const ExternalRef = Type.Object({
  system: Type.String(),
  externalId: Type.String(),
  snapshot: Type.Unknown(),
  syncedAt: Type.String(),
});

export const Job = Type.Object(
  {
    id: Type.String(),
    number: Type.String({ description: 'Human-friendly number, e.g. JOB-2026-000042' }),
    jobType: Type.String(),
    workflow: Type.Object({ key: Type.String(), version: Type.Integer() }),
    stage: Type.Object({
      key: Type.String(),
      name: Type.String(),
      category: Type.String({ enum: ['open', 'active', 'done', 'cancelled'] }),
      department: Nullable(Type.String()),
      enteredAt: DateTime,
      slaDueAt: Nullable(DateTime),
    }),
    title: Type.String(),
    description: Nullable(Type.String()),
    priority: PriorityT,
    location: Nullable(FreeObject),
    address: Nullable(FreeObject),
    parentId: Nullable(Type.String()),
    assignedOrgId: Nullable(Type.String()),
    customData: FreeObject,
    externalRefs: Type.Array(ExternalRef),
    onHold: Type.Boolean(),
    openHoldTypes: Type.Array(Type.String()),
    version: Type.Integer({ description: 'Optimistic-concurrency version; also returned as the ETag' }),
    createdBy: Type.String(),
    createdAt: DateTime,
    updatedAt: DateTime,
    closedAt: Nullable(DateTime),
  },
  {},
);

export const Task = Type.Object(
  {
    id: Type.String(),
    jobId: Type.String(),
    department: Type.String(),
    title: Type.String(),
    description: Nullable(Type.String()),
    status: Type.String({ enum: ['open', 'in_progress', 'done', 'cancelled'] }),
    assignee: Nullable(Type.String()),
    dueAt: Nullable(DateTime),
    stage: Nullable(Type.String()),
    createdBy: Type.String(),
    version: Type.Integer(),
    createdAt: DateTime,
    updatedAt: DateTime,
    completedAt: Nullable(DateTime),
  },
  {},
);

export const Hold = Type.Object(
  {
    id: Type.String(),
    jobId: Type.String(),
    type: Type.String(),
    reason: Nullable(Type.String()),
    ownerDepartment: Nullable(Type.String()),
    expectedClearAt: Nullable(DateTime),
    createdBy: Type.String(),
    createdAt: DateTime,
    clearedAt: Nullable(DateTime),
    clearedBy: Nullable(Type.String()),
    clearNote: Nullable(Type.String()),
    open: Type.Boolean(),
  },
  {},
);

export const GuardFailure = Type.Object({ guard: Type.String(), message: Type.String(), details: Type.Optional(FreeObject) });

export const TransitionEvaluation = Type.Object({
  key: Type.String(),
  name: Type.String(),
  to: Type.String(),
  allowed: Type.Boolean(),
  failures: Type.Array(GuardFailure),
});

export const CloudEvent = Type.Object(
  {
    specversion: Type.Literal('1.0'),
    id: Type.String(),
    source: Type.String(),
    type: Type.String(),
    subject: Nullable(Type.String()),
    time: DateTime,
    datacontenttype: Type.Literal('application/json'),
    sequence: Type.Integer({ description: 'Global, gap-tolerant, strictly increasing position in the event log' }),
    data: FreeObject,
  },
  {},
);

export const CreateJobBody = Type.Object({
  jobType: Key,
  title: Type.String({ minLength: 1, maxLength: 300 }),
  description: Type.Optional(Nullable(Type.String({ maxLength: 10000 }))),
  priority: Type.Optional(PriorityT),
  location: Type.Optional(Nullable(Geometry)),
  address: Type.Optional(Nullable(FreeObject)),
  parentId: Type.Optional(Nullable(Type.String())),
  assignedOrgId: Type.Optional(Nullable(Type.String())),
  customData: Type.Optional(FreeObject),
  externalRefs: Type.Optional(Type.Array(ExternalRefInput, { maxItems: 20 })),
});

export const UpdateJobBody = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
    description: Type.Optional(Nullable(Type.String({ maxLength: 10000 }))),
    priority: Type.Optional(PriorityT),
    location: Type.Optional(Nullable(Geometry)),
    address: Type.Optional(Nullable(FreeObject)),
    parentId: Type.Optional(Nullable(Type.String())),
    assignedOrgId: Type.Optional(Nullable(Type.String())),
    customData: Type.Optional(Type.Unsafe<Record<string, unknown>>({ type: 'object', additionalProperties: true, description: 'JSON Merge Patch (RFC 7396): null removes a key' })),
  },
  { additionalProperties: false },
);

export const ListJobsQuery = Type.Object({
  jobType: Type.Optional(Type.String({ description: 'Comma-separated job type keys' })),
  stage: Type.Optional(Type.String({ description: 'Comma-separated stage keys' })),
  category: Type.Optional(Type.String({ description: 'Comma-separated: open, active, done, cancelled' })),
  department: Type.Optional(Type.String({ description: 'Department owning the current stage (comma-separated)' })),
  priority: Type.Optional(Type.String()),
  assignedOrgId: Type.Optional(Type.String()),
  parentId: Type.Optional(Type.String()),
  externalRef: Type.Optional(Type.String({ description: 'system:externalId, e.g. bss:SO-88231' })),
  onHold: Type.Optional(Type.Boolean()),
  hasAssignment: Type.Optional(Type.Boolean({ description: 'false = jobs with no live booking (scheduled, en route or on site): they still need a crew' })),
  q: Type.Optional(Type.String({ maxLength: 100, description: 'Search job number or title' })),
  createdAfter: Type.Optional(DateTime),
  createdBefore: Type.Optional(DateTime),
  updatedAfter: Type.Optional(DateTime),
  bbox: Type.Optional(Type.String({ description: 'minLon,minLat,maxLon,maxLat' })),
  near: Type.Optional(Type.String({ description: 'lon,lat,radiusMeters' })),
  customData: Type.Optional(Type.String({ description: 'JSON object; matches jobs whose customData contains it' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
  cursor: Type.Optional(Type.String()),
});

export const IfMatchHeader = Type.Object({
  'if-match': Type.Optional(Type.String({ description: 'ETag (version) the change is based on' })),
});

export const errorResponses = (...codes: number[]) =>
  Object.fromEntries(codes.map((c) => [c, Problem])) as Record<number, TSchema>;
