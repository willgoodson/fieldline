import { describe, expect, it } from 'vitest';
import { validateDefinition, transitionsFrom, type WorkflowDefinition } from '../src/workflow/definition.js';
import { evaluateTransition, type GuardContext } from '../src/workflow/engine.js';
import { DEPARTMENTS, DROP_INSTALL_WORKFLOW, FIBER_CUT_WORKFLOW } from '../src/seed/fiber.js';
import { mergePatch } from '../src/lib/merge-patch.js';
import type { Principal } from '../src/auth/principal.js';

const depts = new Set(DEPARTMENTS.map(([k]) => k));

const principal = (over: Partial<Principal> = {}): Principal => ({
  clientId: 'cli_x', name: 'x', role: 'dispatcher', scopes: ['jobs:transition'], orgId: null, departments: [], ...over,
});

const ctx = (over: Partial<GuardContext> = {}, job: Partial<GuardContext['job']> = {}): GuardContext => ({
  job: { stage: 'received', stageEnteredAt: new Date('2026-12-10T12:00:00Z'), customData: {}, hasLocation: true, assignedOrgId: null, department: 'scheduling', ...job },
  openHolds: [],
  tasks: [],
  forms: [],
  attachments: [],
  activeAssignments: 0,
  dependencies: [],
  children: [],
  usage: [],
  input: {},
  principal: principal(),
  ...over,
});

const t = (def: WorkflowDefinition, key: string) => def.transitions.find((x) => x.key === key)!;

describe('workflow definition validation', () => {
  it('accepts the seeded workflows', () => {
    expect(validateDefinition(DROP_INSTALL_WORKFLOW, depts)).toEqual([]);
    expect(validateDefinition(FIBER_CUT_WORKFLOW, depts)).toEqual([]);
  });

  it('reports structural and semantic problems', () => {
    const bad = {
      initialStage: 'nope',
      stages: [
        { key: 'a', name: 'A', category: 'open', department: 'ghost_dept' },
        { key: 'a', name: 'A again', category: 'active' },
        { key: 'orphan', name: 'Orphan', category: 'active' },
      ],
      transitions: [{ key: 'go', name: 'Go', from: ['a', 'missing'], to: 'zzz' }],
    };
    const messages = validateDefinition(bad, depts).map((p) => p.message);
    expect(messages).toEqual(expect.arrayContaining([
      "duplicate stage 'a'",
      "unknown department 'ghost_dept'",
      "initial stage 'nope' is not defined",
      "at least one stage must have category 'done'",
      "unknown stage 'zzz'",
      "unknown stage 'missing'",
      "stage 'orphan' is unreachable",
    ]));
  });

  it('rejects malformed shapes with JSON pointers', () => {
    const problems = validateDefinition({ initialStage: 'x', stages: [], transitions: [] });
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]!.path).toMatch(/^\//);
  });

  it("'*' sources apply to non-terminal stages only", () => {
    expect(transitionsFrom(DROP_INSTALL_WORKFLOW, 'in_progress').map((x) => x.key)).toContain('cancel');
    expect(transitionsFrom(DROP_INSTALL_WORKFLOW, 'closed').map((x) => x.key)).not.toContain('cancel');
  });
});

describe('guard evaluation', () => {
  it('lists every failing guard', () => {
    const r = evaluateTransition(t(DROP_INSTALL_WORKFLOW, 'schedule'), ctx({}, { hasLocation: false }));
    expect(r.allowed).toBe(false);
    expect(r.failures.map((f) => f.guard)).toEqual(['requiredFields', 'hasLocation', 'hasAssignment']);
    expect(r.failures[0]!.details).toEqual({ missing: ['scheduled_date', 'appointment_window'] });
  });

  it('passes when facts satisfy the guards', () => {
    const r = evaluateTransition(t(DROP_INSTALL_WORKFLOW, 'schedule'), ctx({ activeAssignments: 1 }, { customData: { scheduled_date: '2026-12-12', appointment_window: 'am' } }));
    expect(r).toMatchObject({ allowed: true, failures: [] });
  });

  it('holds and open tasks in the stage block progress', () => {
    const r = evaluateTransition(t(DROP_INSTALL_WORKFLOW, 'locates_complete'), ctx({
      openHolds: [{ type: 'locate_pending' }],
      tasks: [{ status: 'open', department: 'locates', stage: 'locate_pending' }, { status: 'open', department: 'qa', stage: 'other' }],
    }, { stage: 'locate_pending', department: 'locates' }));
    expect(r.failures.map((f) => f.message)).toEqual(['job has open holds: locate_pending', '1 task(s) still open']);
  });

  it('fieldIn checks values', () => {
    const tr = t(DROP_INSTALL_WORKFLOW, 'ready_no_dig');
    expect(evaluateTransition(tr, ctx({}, { customData: { install_method: 'underground' } })).allowed).toBe(false);
    expect(evaluateTransition(tr, ctx({}, { customData: { install_method: 'aerial' } })).allowed).toBe(true);
  });

  it('enforces roles, contractor org and department scoping', () => {
    const tr = t(DROP_INSTALL_WORKFLOW, 'start_install');
    const tech = principal({ role: 'technician', departments: ['splicing'] });
    expect(evaluateTransition(tr, ctx({ principal: tech }, { department: 'field_ops' })).failures[0]!.guard).toBe('department');
    const contractor = principal({ role: 'contractor', orgId: 'org_a' });
    expect(evaluateTransition(tr, ctx({ principal: contractor }, { assignedOrgId: 'org_b' })).failures[0]!.guard).toBe('org');
    expect(evaluateTransition(tr, ctx({ principal: contractor }, { assignedOrgId: 'org_a' })).allowed).toBe(true);
    const svc = principal({ role: 'service' });
    expect(evaluateTransition(tr, ctx({ principal: svc })).failures[0]!.guard).toBe('role');
    const admin = principal({ role: 'admin' });
    expect(evaluateTransition(tr, ctx({ principal: admin })).allowed).toBe(true);
    const noScope = principal({ role: 'admin', scopes: [] });
    expect(evaluateTransition(tr, ctx({ principal: noScope })).failures[0]!.guard).toBe('scope');
  });
});

describe('field evidence guards', () => {
  const def: WorkflowDefinition = {
    initialStage: 'a',
    stages: [{ key: 'a', name: 'A', category: 'active' }, { key: 'b', name: 'B', category: 'done' }],
    transitions: [{
      key: 'go', name: 'Go', from: ['a'], to: 'b',
      guards: [
        { type: 'hasAssignment' },
        { type: 'formSubmitted', form: 'site_safety', scope: 'stage' },
        { type: 'attachments', kind: 'photo', tag: 'ont', min: 2 },
      ],
    }],
  };
  const before = new Date('2026-12-10T11:00:00Z');
  const after = new Date('2026-12-10T13:00:00Z');

  it('reports what evidence is missing', () => {
    const r = evaluateTransition(def.transitions[0]!, ctx({
      forms: [{ templateKey: 'site_safety', submittedAt: before }], // submitted in an earlier stage
      attachments: [{ kind: 'photo', tags: ['ont'], storedAt: after }, { kind: 'photo', tags: ['nid'], storedAt: after }],
    }));
    expect(r.failures.map((f) => f.message)).toEqual([
      'no crew is assigned',
      "form 'site_safety' has not been submitted in this stage",
      "needs 2 photo tagged 'ont'(s), has 1",
    ]);
  });

  it('passes with the evidence in place', () => {
    const r = evaluateTransition(def.transitions[0]!, ctx({
      activeAssignments: 1,
      forms: [{ templateKey: 'site_safety', submittedAt: after }],
      attachments: [{ kind: 'photo', tags: ['ont'], storedAt: before }, { kind: 'photo', tags: ['ont', 'x'], storedAt: after }],
    }));
    expect(r.allowed).toBe(true);
  });
});

describe('merge patch', () => {
  it('follows RFC 7396', () => {
    expect(mergePatch({ a: 1, b: { c: 2, d: 3 }, e: [1] }, { a: null, b: { c: 9 }, e: [2], f: 'x' })).toEqual({ b: { c: 9, d: 3 }, e: [2], f: 'x' });
  });
});
