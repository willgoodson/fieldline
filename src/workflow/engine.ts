import type { Principal } from '../auth/principal.js';
import { stageOf, transitionsFrom, type GuardDef, type TransitionDef, type WorkflowDefinition } from './definition.js';

/** The facts guards are evaluated against. Pure data: no database access here. */
export interface GuardContext {
  job: {
    stage: string;
    stageEnteredAt: Date;
    customData: Record<string, unknown>;
    hasLocation: boolean;
    assignedOrgId: string | null;
    department: string | null;
  };
  openHolds: { type: string }[];
  tasks: { status: string; department: string; stage: string | null }[];
  /** Form submissions on the job. */
  forms: { templateKey: string; submittedAt: Date }[];
  /** Stored (not pending or deleted) attachments on the job. */
  attachments: { kind: string; tags: string[]; storedAt: Date }[];
  activeAssignments: number;
  /** Jobs this job depends on. */
  dependencies: { number: string; category: string }[];
  /** Direct child jobs. */
  children: { number: string; jobType: string; category: string }[];
  /** Time & material entries that are not deleted. */
  usage: { kind: string; code: string; status: string }[];
  /** Input supplied with the transition request (already merged into job.customData). */
  input: Record<string, unknown>;
  principal: Principal;
}

export interface GuardFailure {
  guard: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface TransitionEvaluation {
  key: string;
  name: string;
  to: string;
  allowed: boolean;
  failures: GuardFailure[];
}

export function getPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const isPresent = (v: unknown) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);

function checkGuard(g: GuardDef, ctx: GuardContext): GuardFailure | null {
  switch (g.type) {
    case 'requiredFields': {
      const missing = g.fields.filter((f) => !isPresent(getPath(ctx.job.customData, f)));
      return missing.length ? { guard: g.type, message: `missing required fields: ${missing.join(', ')}`, details: { missing } } : null;
    }
    case 'requiredInput': {
      const missing = g.fields.filter((f) => !isPresent(getPath(ctx.input, f)));
      return missing.length ? { guard: g.type, message: `transition input must include: ${missing.join(', ')}`, details: { missing } } : null;
    }
    case 'noOpenHolds': {
      const blocking = ctx.openHolds.filter((h) => !g.holdTypes || g.holdTypes.includes(h.type)).map((h) => h.type);
      return blocking.length ? { guard: g.type, message: `job has open holds: ${blocking.join(', ')}`, details: { holds: blocking } } : null;
    }
    case 'tasksComplete': {
      const scope = g.scope ?? 'stage';
      const open = ctx.tasks.filter(
        (t) =>
          (t.status === 'open' || t.status === 'in_progress') &&
          (scope === 'job' || t.stage === ctx.job.stage) &&
          (!g.department || t.department === g.department),
      );
      return open.length ? { guard: g.type, message: `${open.length} task(s) still open`, details: { openTasks: open.length } } : null;
    }
    case 'fieldIn': {
      const value = getPath(ctx.job.customData, g.field);
      return g.values.some((v) => v === value)
        ? null
        : { guard: g.type, message: `${g.field} must be one of: ${g.values.map(String).join(', ')}`, details: { field: g.field, value } };
    }
    case 'hasLocation':
      return ctx.job.hasLocation ? null : { guard: g.type, message: 'job has no location' };
    case 'assignedOrg':
      return ctx.job.assignedOrgId ? null : { guard: g.type, message: 'job is not assigned to an organization' };
    case 'hasAssignment':
      return ctx.activeAssignments > 0 ? null : { guard: g.type, message: 'no crew is assigned' };
    case 'formSubmitted': {
      const since = (g.scope ?? 'job') === 'stage' ? ctx.job.stageEnteredAt.getTime() : -Infinity;
      const found = ctx.forms.some((f) => f.templateKey === g.form && f.submittedAt.getTime() >= since);
      return found ? null : { guard: g.type, message: `form '${g.form}' has not been submitted${since > -Infinity ? ' in this stage' : ''}`, details: { form: g.form } };
    }
    case 'attachments': {
      const since = (g.scope ?? 'job') === 'stage' ? ctx.job.stageEnteredAt.getTime() : -Infinity;
      const have = ctx.attachments.filter(
        (a) => (!g.kind || a.kind === g.kind) && (!g.tag || a.tags.includes(g.tag)) && a.storedAt.getTime() >= since,
      ).length;
      const what = [g.kind ?? 'attachment', g.tag ? `tagged '${g.tag}'` : ''].filter(Boolean).join(' ');
      return have >= g.min ? null : { guard: g.type, message: `needs ${g.min} ${what}(s), has ${have}`, details: { required: g.min, have, kind: g.kind, tag: g.tag } };
    }
    case 'dependenciesComplete': {
      const cancelled = ctx.dependencies.filter((d) => d.category === 'cancelled').map((d) => d.number);
      const waiting = ctx.dependencies.filter((d) => d.category === 'open' || d.category === 'active').map((d) => d.number);
      if (!cancelled.length && !waiting.length) return null;
      const parts = [waiting.length ? `waiting on ${waiting.join(', ')}` : '', cancelled.length ? `${cancelled.join(', ')} cancelled (remove or replace the dependency)` : ''];
      return { guard: g.type, message: parts.filter(Boolean).join('; '), details: { waiting, cancelled } };
    }
    case 'childrenComplete': {
      const relevant = ctx.children.filter((c) => !g.jobTypes || g.jobTypes.includes(c.jobType));
      const open = relevant.filter((c) => c.category === 'open' || c.category === 'active').map((c) => c.number);
      const done = relevant.filter((c) => c.category === 'done').length;
      const min = g.min ?? 1;
      if (open.length) return { guard: g.type, message: `${open.length} child job(s) still open: ${open.slice(0, 5).join(', ')}${open.length > 5 ? '…' : ''}`, details: { open, done } };
      if (done < min) return { guard: g.type, message: `needs ${min} completed child job(s), has ${done}`, details: { open, done, required: min } };
      return null;
    }
    case 'usageRecorded': {
      const min = g.min ?? 1;
      const have = ctx.usage.filter((u) => u.status !== 'rejected' && (!g.kind || u.kind === g.kind) && (!g.code || u.code === g.code)).length;
      const what = g.code ?? (g.kind ? `${g.kind}` : 'time & material');
      return have >= min ? null : { guard: g.type, message: `needs ${min} ${what} entr${min === 1 ? 'y' : 'ies'}, has ${have}`, details: { required: min, have } };
    }
    case 'usageReviewed': {
      const pending = ctx.usage.filter((u) => u.status === 'submitted').length;
      return pending ? { guard: g.type, message: `${pending} time & material entr${pending === 1 ? 'y is' : 'ies are'} waiting for review`, details: { pending } } : null;
    }
  }
}

/** Whether the principal may drive this transition at all (role list + scoping). */
export function authorizationFailure(t: TransitionDef, ctx: GuardContext): GuardFailure | null {
  const p = ctx.principal;
  if (!p.scopes.includes('jobs:transition')) return { guard: 'scope', message: "requires scope 'jobs:transition'" };
  if (p.role === 'admin') return null;
  if (t.roles && !t.roles.includes(p.role)) return { guard: 'role', message: `role '${p.role}' may not perform '${t.key}'`, details: { roles: t.roles } };
  if (p.role === 'contractor' && ctx.job.assignedOrgId !== p.orgId) return { guard: 'org', message: 'job is not assigned to your organization' };
  if ((p.role === 'department_lead' || p.role === 'technician') && p.departments.length > 0) {
    if (!ctx.job.department || !p.departments.includes(ctx.job.department)) {
      return { guard: 'department', message: `current stage belongs to department '${ctx.job.department ?? 'none'}'` };
    }
  }
  return null;
}

export function evaluateTransition(t: TransitionDef, ctx: GuardContext): TransitionEvaluation {
  const failures: GuardFailure[] = [];
  const auth = authorizationFailure(t, ctx);
  if (auth) failures.push(auth);
  for (const g of t.guards ?? []) {
    const f = checkGuard(g, ctx);
    if (f) failures.push(f);
  }
  return { key: t.key, name: t.name, to: t.to, allowed: failures.length === 0, failures };
}

export function availableTransitions(def: WorkflowDefinition, ctx: GuardContext): TransitionEvaluation[] {
  return transitionsFrom(def, ctx.job.stage).map((t) => evaluateTransition(t, ctx));
}

export function findTransition(def: WorkflowDefinition, stage: string, key: string): TransitionDef | undefined {
  return transitionsFrom(def, stage).find((t) => t.key === key);
}

export { stageOf };
