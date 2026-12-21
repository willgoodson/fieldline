// Shapes and words for the inbound mapping editor. The operations themselves (fields, choices) come from
// GET /integrations/operations, so the editor and the server agree on what a step can say.
import type { InjectionKey, Ref } from 'vue';
import type { Answer } from '@/shared/api';
import { cap } from '@/shared/format';

export type OpSpec = Answer<'/integrations/operations', 'get'>['items'][number];
export type OpField = OpSpec['fields'][number];
export type Preset = Answer<'/integrations/presets', 'get'>['items'][number];

export interface FieldCfg { path: string; type: string; required?: boolean }
export interface LetCfg { name: string; value: string }
export interface StepCfg { op: string; [setting: string]: unknown }
export interface MessageCfg {
  type: string;
  description?: string;
  fields?: FieldCfg[];
  let?: LetCfg[];
  steps: StepCfg[];
  result?: Record<string, string>;
}
export interface MappingConfig {
  preset?: string;
  envelope?: { type?: string; data?: string };
  settings?: Record<string, unknown>;
  messages: MessageCfg[];
}
export interface ConfigProblem { path: string; message: string }

/** Reads a stored config into the editor's shape, filling in what may be left out. */
export function toMapping(raw: unknown): MappingConfig {
  const c = JSON.parse(JSON.stringify(raw ?? {})) as Partial<MappingConfig>; // a deep copy, also of reactive proxies
  return { ...c, settings: c.settings ?? {}, messages: (c.messages ?? []).map((m) => ({ ...m, fields: m.fields ?? [], let: m.let ?? [], steps: m.steps ?? [] })) };
}

/** Problems of the last save or test, by JSON pointer, for inline messages next to the field they are about. */
export const PROBLEMS: InjectionKey<Ref<ConfigProblem[]>> = Symbol('mapping problems');

export function problemsAt(all: ConfigProblem[], path: string): string[] {
  return all.filter((p) => p.path === path).map((p) => cap(p.message.replace(/^.*?: (?=[^:]*$)/, '').replace(/`/g, '')));
}

/** Plain names for step settings; unknown ones fall back to the key. */
export const SETTING_LABELS: Record<string, string> = {
  when: 'Only when',
  as: 'Save the outcome as',
  system: 'External system',
  externalId: 'External id',
  jobType: 'Job type',
  set: 'Job fields',
  customData: 'Custom fields',
  snapshot: 'Cached copy of the record',
  ifClosed: 'If the job is closed',
  closedReason: 'Reason logged when closed',
  by: 'Match by',
  number: 'Job number',
  ifMissing: 'If no job matches',
  missingReason: 'Reason logged when no job matches',
  unknownCustomFields: 'Custom fields the job type does not have',
  onRefused: 'If the job refuses the change',
  transition: 'Workflow step (transition key)',
  input: 'Step input',
  comment: 'Comment',
  reason: 'Reason',
  reasonField: 'Input field for the reason',
  holdType: 'Hold type',
  ownerDepartment: 'Owner department',
  expectedClearAt: 'Expected to clear at',
  holdTypes: 'Hold types',
  note: 'Note',
  text: 'Note text',
  visibility: 'Visible to',
  department: 'Department',
  title: 'Title',
  description: 'Description',
  skipIfOpen: 'Skip when an open task has this title',
  status: 'Log the message as',
  result: 'Result',
  address: 'Address',
  location: 'Location',
  priority: 'Priority',
  assignedOrgId: 'Assigned company',
  parentId: 'Parent job',
  siteContact: 'Site contact',
};

/** Examples shown as placeholders, so an empty box says what goes in it. */
export const SETTING_EXAMPLES: Record<string, string> = {
  when: 'data.status == "open"',
  as: 'order',
  system: 'settings.system',
  externalId: 'data.orderId',
  jobType: 'settings.jobTypes[data.orderType]',
  customData: '{service_tier: data.tier}',
  snapshot: '{status: data.status}',
  closedReason: '"the job is closed"',
  number: 'data.jobNumber',
  missingReason: '"no job for " + data.id',
  transition: '"schedule"',
  input: '{scheduled_date: data.date}',
  comment: '"Updated by the CRM"',
  reason: 'data.reason ?? "no reason given"',
  reasonField: '"cancel_reason"',
  holdType: '"customer_unavailable"',
  ownerDepartment: '"engineering"',
  expectedClearAt: 'data.until',
  holdTypes: '["locate_pending"]',
  note: '"Cleared by the 811 center"',
  text: '"Customer called: " + data.message',
  department: '"locates"',
  title: '"Resolve conflict on " + data.ticket',
  description: 'data.details',
};

export const CHOICE_LABELS: Record<string, string> = {
  ignore: 'Ignore the message',
  fail: 'Fail the message (it can be replayed)',
  continue: 'Carry on',
  externalRef: 'External ref (system + id)',
  number: 'Job number or id',
  keep: 'Send them (the job type may refuse)',
  drop: 'Leave them out',
  everyone: 'Everyone',
  office: 'Office only',
  ignored: 'Ignored',
  processed: 'Processed',
};

export const FIELD_TYPE_LABELS: Record<string, string> = {
  string: 'Text', number: 'Number', boolean: 'True / false', object: 'Object', array: 'List', any: 'Anything',
};

export const STATUS_LABELS: Record<string, string> = {
  run: 'Runs', skipped: 'Skipped', stopped: 'Stops here', refused: 'Refused', failed: 'Fails',
};

/** A new step with the settings the operation needs, empty. */
export function newStep(spec: OpSpec): StepCfg {
  const step: StepCfg = { op: spec.op };
  for (const f of spec.fields) {
    if (!f.required) continue;
    step[f.name] = f.kind === 'map' ? {} : f.kind === 'choice' ? f.choices?.[0] : '';
  }
  if (spec.op === 'upsertJob') step.set = { title: '' };
  if (spec.op === 'findJob') Object.assign(step, { by: 'externalRef', externalId: '' });
  return step;
}
