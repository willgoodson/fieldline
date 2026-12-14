/**
 * What the black-box tests know about a workflow definition: the shapes the API returns, and the two rules a client
 * needs to read one (which stages are terminal, which transitions leave a stage). The server's own validation and
 * guard engine are covered by Go unit tests (internal/workflow). The guard and action type lists come from the
 * published contract, so adding a type to openapi/openapi.json makes the all-workflows suite demand a checker for it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const ROLES = ['admin', 'dispatcher', 'department_lead', 'technician', 'contractor', 'service', 'read_only'] as const;
export type Role = (typeof ROLES)[number];

export type StageCategory = 'open' | 'active' | 'done' | 'cancelled';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type GuardDefT = { type: string; [k: string]: any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ActionDefT = { type: string; [k: string]: any };

export interface StageDef { key: string; name: string; category: StageCategory; department?: string; slaHours?: number; description?: string }
export interface TransitionDef {
  key: string;
  name: string;
  from: string[];
  to: string;
  guards?: GuardDefT[];
  actions?: ActionDefT[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
}
export interface WorkflowDefinition {
  initialStage: string;
  stages: StageDef[];
  transitions: TransitionDef[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
}

export const isTerminal = (category: StageCategory) => category === 'done' || category === 'cancelled';

/** The transitions available from a stage: those naming it, plus the '*' ones when the stage is not terminal. */
export function transitionsFrom(def: WorkflowDefinition, stageKey: string): TransitionDef[] {
  const stage = def.stages.find((s) => s.key === stageKey);
  if (!stage) throw new Error(`unknown stage '${stageKey}'`);
  return def.transitions.filter((t) => t.from.includes(stageKey) || (t.from.includes('*') && !isTerminal(stage.category)));
}

// ---- guard and action type lists, from the contract ----

interface Schema { properties?: Record<string, Schema & { enum?: string[]; anyOf?: Schema[] }>; items?: Schema; anyOf?: Schema[]; enum?: string[] }
const spec = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', 'openapi', 'openapi.json'), 'utf8'));
const transitionProps: Record<string, { items: { anyOf: Schema[] } }> =
  spec.paths['/workflows/{key}/draft'].put.requestBody.content['application/json'].schema.properties.definition.properties.transitions.items.properties;
const typesOf = (anyOf: Schema[]): string[] => anyOf.map((s) => s.properties!.type!.enum![0]!);

export const GUARD_TYPES: string[] = typesOf(transitionProps.guards!.items.anyOf);
export const ACTION_TYPES: string[] = typesOf(transitionProps.actions!.items.anyOf);
