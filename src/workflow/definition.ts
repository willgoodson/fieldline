import Type, { type Static } from 'typebox';
import { Ajv } from 'ajv';

/**
 * Workflow definitions are data, edited by admins and stored as versioned JSON.
 * A definition is a state machine of stages (each owned by a department) plus
 * transitions guarded by rules and carrying side-effect actions.
 */

export const ROLES = ['admin', 'dispatcher', 'department_lead', 'technician', 'contractor', 'service', 'read_only'] as const;
export const RoleSchema = Type.Union([
  Type.Literal('admin'),
  Type.Literal('dispatcher'),
  Type.Literal('department_lead'),
  Type.Literal('technician'),
  Type.Literal('contractor'),
  Type.Literal('service'),
  Type.Literal('read_only'),
]);
export type Role = Static<typeof RoleSchema>;

const Key = Type.String({ pattern: '^[a-z][a-z0-9_]*$', maxLength: 64 });

export const StageCategory = Type.Union([Type.Literal('open'), Type.Literal('active'), Type.Literal('done'), Type.Literal('cancelled')]);
export type StageCategory = Static<typeof StageCategory>;

export const StageDef = Type.Object(
  {
    key: Key,
    name: Type.String({ minLength: 1 }),
    category: StageCategory,
    department: Type.Optional(Key),
    slaHours: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    description: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

/** Evidence (forms, attachments) counted over the whole job or only since the current stage was entered. */
const EvidenceScope = Type.Union([Type.Literal('stage'), Type.Literal('job')]);

export const AttachmentKind = Type.Union([
  Type.Literal('photo'),
  Type.Literal('document'),
  Type.Literal('redline'),
  Type.Literal('as_built'),
  Type.Literal('signature'),
  Type.Literal('other'),
]);
export type AttachmentKind = Static<typeof AttachmentKind>;

export const UsageKind = Type.Union([Type.Literal('labor'), Type.Literal('material'), Type.Literal('equipment'), Type.Literal('unit')]);
export type UsageKind = Static<typeof UsageKind>;

export const GuardDef = Type.Union([
  Type.Object({ type: Type.Literal('requiredFields'), fields: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('requiredInput'), fields: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('noOpenHolds'), holdTypes: Type.Optional(Type.Array(Key)) }, { additionalProperties: false }),
  Type.Object(
    {
      type: Type.Literal('tasksComplete'),
      scope: Type.Optional(Type.Union([Type.Literal('stage'), Type.Literal('job')])),
      department: Type.Optional(Key),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('fieldIn'), field: Type.String({ minLength: 1 }), values: Type.Array(Type.Unknown(), { minItems: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object({ type: Type.Literal('hasLocation') }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('assignedOrg') }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('hasAssignment') }, { additionalProperties: false }),
  Type.Object(
    { type: Type.Literal('formSubmitted'), form: Key, scope: Type.Optional(EvidenceScope) },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('attachments'),
      min: Type.Integer({ minimum: 1 }),
      kind: Type.Optional(AttachmentKind),
      tag: Type.Optional(Type.String({ minLength: 1 })),
      scope: Type.Optional(EvidenceScope),
    },
    { additionalProperties: false },
  ),
  /** Every job this one depends on is done. */
  Type.Object({ type: Type.Literal('dependenciesComplete') }, { additionalProperties: false }),
  /** Child jobs (optionally only some job types) are all finished; at least `min` of them are done. */
  Type.Object(
    {
      type: Type.Literal('childrenComplete'),
      jobTypes: Type.Optional(Type.Array(Key, { minItems: 1 })),
      min: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  /** At least `min` time & material entries (optionally of a kind or code) are recorded and not rejected. */
  Type.Object(
    {
      type: Type.Literal('usageRecorded'),
      kind: Type.Optional(UsageKind),
      code: Type.Optional(Type.String({ minLength: 1 })),
      min: Type.Optional(Type.Integer({ minimum: 1 })),
    },
    { additionalProperties: false },
  ),
  /** No time & material entry is still waiting for review. */
  Type.Object({ type: Type.Literal('usageReviewed') }, { additionalProperties: false }),
]);
export type GuardDef = Static<typeof GuardDef>;

export const ActionDef = Type.Union([
  Type.Object(
    {
      type: Type.Literal('createTask'),
      department: Key,
      title: Type.String({ minLength: 1 }),
      description: Type.Optional(Type.String()),
      dueInHours: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('addHold'),
      holdType: Key,
      reason: Type.Optional(Type.String()),
      ownerDepartment: Type.Optional(Key),
      expectedClearInHours: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('clearHolds'), holdTypes: Type.Optional(Type.Array(Key)), note: Type.Optional(Type.String()) },
    { additionalProperties: false },
  ),
  Type.Object({ type: Type.Literal('cancelOpenTasks') }, { additionalProperties: false }),
  /**
   * Sends the job to a set-up target (billing, 811, a dispatch system...). The target's
   * transform shapes the payload. A target that is not set up yet receives nothing,
   * but the send is still recorded in the job's history.
   */
  Type.Object(
    { type: Type.Literal('send'), target: Key, note: Type.Optional(Type.String()) },
    { additionalProperties: false },
  ),
  /**
   * Alerts people in the app: the crew booked on the job, departments and/or roles.
   * `message` may use {number}, {title}, {stage} and {address}. With `target`, the alert
   * is also sent to that set-up target (an SMS or email gateway, say).
   */
  Type.Object(
    {
      type: Type.Literal('notify'),
      to: Type.Object(
        {
          assignedCrew: Type.Optional(Type.Boolean()),
          departments: Type.Optional(Type.Array(Key)),
          roles: Type.Optional(Type.Array(Type.String())),
        },
        { additionalProperties: false },
      ),
      message: Type.String({ minLength: 1 }),
      urgent: Type.Optional(Type.Boolean()),
      target: Type.Optional(Key),
    },
    { additionalProperties: false },
  ),
  /**
   * Creates child jobs (once per key, however often the stage is entered).
   * Children inherit location, address, priority and org from the parent;
   * `dependsOn` names earlier children that must be done first.
   */
  Type.Object(
    {
      type: Type.Literal('createChildJobs'),
      jobs: Type.Array(
        Type.Object(
          {
            key: Key,
            jobType: Key,
            title: Type.String({ minLength: 1, description: 'Prefixed to the parent title: "<title> – <parent title>"' }),
            dependsOn: Type.Optional(Type.Array(Key)),
            priority: Type.Optional(Type.Union([Type.Literal('emergency'), Type.Literal('high'), Type.Literal('normal'), Type.Literal('low')])),
          },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    },
    { additionalProperties: false },
  ),
]);
export type ActionDef = Static<typeof ActionDef>;

export const TransitionDef = Type.Object(
  {
    key: Key,
    name: Type.String({ minLength: 1 }),
    /** Source stages; `*` means any stage whose category is open or active. */
    from: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    to: Key,
    roles: Type.Optional(Type.Array(RoleSchema, { minItems: 1 })),
    guards: Type.Optional(Type.Array(GuardDef)),
    actions: Type.Optional(Type.Array(ActionDef)),
    description: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type TransitionDef = Static<typeof TransitionDef>;

export const WorkflowDefinition = Type.Object(
  {
    initialStage: Key,
    stages: Type.Array(StageDef, { minItems: 2 }),
    transitions: Type.Array(TransitionDef, { minItems: 1 }),
    /** Actions run once when a job is created. */
    onCreate: Type.Optional(Type.Array(ActionDef)),
  },
  { additionalProperties: false },
);
export type WorkflowDefinition = Static<typeof WorkflowDefinition>;
export type StageDef = Static<typeof StageDef>;

const ajv = new Ajv({ allErrors: true, strict: false });
const validateShape = ajv.compile(WorkflowDefinition);

export interface DefinitionProblem {
  path: string;
  message: string;
}

export const isTerminal = (category: StageCategory) => category === 'done' || category === 'cancelled';

/**
 * Structural and semantic validation. `knownDepartments` lets callers check
 * department references against the database.
 */
export function validateDefinition(def: unknown, knownDepartments?: Set<string>, knownJobTypes?: Set<string>): DefinitionProblem[] {
  if (!validateShape(def)) {
    return (validateShape.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message ?? 'invalid' }));
  }
  const d = def as WorkflowDefinition;
  const problems: DefinitionProblem[] = [];
  const stageKeys = new Set<string>();
  d.stages.forEach((s, i) => {
    if (stageKeys.has(s.key)) problems.push({ path: `/stages/${i}/key`, message: `duplicate stage '${s.key}'` });
    stageKeys.add(s.key);
    if (s.department && knownDepartments && !knownDepartments.has(s.department)) {
      problems.push({ path: `/stages/${i}/department`, message: `unknown department '${s.department}'` });
    }
  });
  const initial = d.stages.find((s) => s.key === d.initialStage);
  if (!initial) problems.push({ path: '/initialStage', message: `initial stage '${d.initialStage}' is not defined` });
  else if (isTerminal(initial.category)) problems.push({ path: '/initialStage', message: 'initial stage cannot be terminal' });
  if (!d.stages.some((s) => s.category === 'done')) problems.push({ path: '/stages', message: "at least one stage must have category 'done'" });

  const checkActions = (actions: ActionDef[] | undefined, base: string) =>
    actions?.forEach((a, j) => {
      const dept = a.type === 'createTask' ? a.department : a.type === 'addHold' ? a.ownerDepartment : undefined;
      if (dept && knownDepartments && !knownDepartments.has(dept)) {
        problems.push({ path: `${base}/${j}`, message: `unknown department '${dept}'` });
      }
      if (a.type === 'notify') {
        if (!a.to.assignedCrew && !a.to.departments?.length && !a.to.roles?.length) {
          problems.push({ path: `${base}/${j}/to`, message: 'notify needs at least one audience: assignedCrew, departments or roles' });
        }
        for (const d of a.to.departments ?? []) {
          if (knownDepartments && !knownDepartments.has(d)) problems.push({ path: `${base}/${j}/to/departments`, message: `unknown department '${d}'` });
        }
      }
      if (a.type === 'createChildJobs') {
        const seen = new Set<string>();
        a.jobs.forEach((c, k) => {
          const at = `${base}/${j}/jobs/${k}`;
          if (seen.has(c.key)) problems.push({ path: `${at}/key`, message: `duplicate child key '${c.key}'` });
          for (const d of c.dependsOn ?? []) {
            if (!seen.has(d)) problems.push({ path: `${at}/dependsOn`, message: `'${d}' must be an earlier child in this list` });
          }
          if (knownJobTypes && !knownJobTypes.has(c.jobType)) problems.push({ path: `${at}/jobType`, message: `unknown job type '${c.jobType}'` });
          seen.add(c.key);
        });
      }
    });
  checkActions(d.onCreate, '/onCreate');

  const transitionKeys = new Set<string>();
  d.transitions.forEach((t, i) => {
    const base = `/transitions/${i}`;
    if (transitionKeys.has(t.key)) problems.push({ path: `${base}/key`, message: `duplicate transition '${t.key}'` });
    transitionKeys.add(t.key);
    if (!stageKeys.has(t.to)) problems.push({ path: `${base}/to`, message: `unknown stage '${t.to}'` });
    t.from.forEach((f, j) => {
      if (f !== '*' && !stageKeys.has(f)) problems.push({ path: `${base}/from/${j}`, message: `unknown stage '${f}'` });
    });
    if (t.from.includes('*') && t.from.length > 1) problems.push({ path: `${base}/from`, message: "'*' must be the only source stage" });
    t.guards?.forEach((g, j) => {
      if (g.type === 'tasksComplete' && g.department && knownDepartments && !knownDepartments.has(g.department)) {
        problems.push({ path: `${base}/guards/${j}`, message: `unknown department '${g.department}'` });
      }
    });
    checkActions(t.actions, `${base}/actions`);
  });

  // Every non-initial stage should be reachable by some transition.
  const targets = new Set(d.transitions.map((t) => t.to));
  d.stages.forEach((s, i) => {
    if (s.key !== d.initialStage && !targets.has(s.key)) {
      problems.push({ path: `/stages/${i}`, message: `stage '${s.key}' is unreachable` });
    }
  });
  return problems;
}

export function stageOf(def: WorkflowDefinition, key: string): StageDef {
  const stage = def.stages.find((s) => s.key === key);
  if (!stage) throw new Error(`stage '${key}' not in workflow`);
  return stage;
}

/** Transitions whose source includes the given stage. */
export function transitionsFrom(def: WorkflowDefinition, stageKey: string): TransitionDef[] {
  const stage = stageOf(def, stageKey);
  return def.transitions.filter((t) => t.from.includes(stageKey) || (t.from.includes('*') && !isTerminal(stage.category)));
}
