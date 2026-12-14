// What the visual editor offers: the guard and action types, with the settings each one has.
import { humanize } from '@/shared/format';
import type { Item, Lookups } from './types';

const pairs = (arr: string[]): [string, string][] => arr.map((x) => [x, humanize(x)]);
export const ROLE_LIST = ['admin', 'dispatcher', 'department_lead', 'technician', 'contractor', 'service'];
export const CATEGORIES = ['open', 'active', 'done', 'cancelled'];
export const PRIORITIES = ['emergency', 'high', 'normal', 'low'];
const ATTACHMENT_KINDS = ['photo', 'document', 'redline', 'as_built', 'signature', 'other'];
const USAGE_KINDS = ['labor', 'material', 'equipment', 'unit'];

export type OptionSource = 'departments' | 'forms' | 'jobTypes' | 'targets' | 'jobFields';
export interface FieldDef {
  name: string;
  label: string;
  kind: 'text' | 'textarea' | 'number' | 'int' | 'select' | 'csv' | 'values' | 'multi';
  options?: OptionSource | [string, string][];
  none?: string;
  required?: boolean;
  optional?: boolean;
  min?: number;
}
export interface TypeSpec {
  label: string;
  make: (lookups: Lookups) => Item;
  fields?: FieldDef[];
  /** A type with its own form (notify, child jobs). */
  custom?: 'notify' | 'children';
}

/** Fields of the job types that use this workflow (all job types when none do yet): [key, label]. */
export function jobFieldOptions(lookups: Lookups): [string, string][] {
  const mine = lookups.jobTypes.filter((j) => j.workflowKey === lookups.workflowKey);
  const seen = new Map<string, string>();
  for (const jt of mine.length ? mine : lookups.jobTypes) {
    const props = ((jt.customFieldSchema as { properties?: Record<string, { title?: string }> } | undefined)?.properties ?? {});
    for (const [k, p] of Object.entries(props)) {
      if (!seen.has(k)) seen.set(k, `${p.title ?? k.replaceAll('_', ' ')}${mine.length ? '' : ` (${jt.name})`}`);
    }
  }
  return [...seen];
}

export function optionList(name: OptionSource | [string, string][] | undefined, lookups: Lookups): [string, string][] {
  if (Array.isArray(name)) return name;
  if (name === 'departments') return lookups.departments.map((d) => [d.key, d.name]);
  if (name === 'forms') return lookups.forms.map((f) => [f.key, f.name]);
  if (name === 'jobTypes') return lookups.jobTypes.map((j) => [j.key, j.name]);
  if (name === 'targets') return lookups.targets.map((t) => [t.key, t.name || t.key]);
  if (name === 'jobFields') return jobFieldOptions(lookups);
  return [];
}

const SCOPE_STAGE: [string, string][] = [['stage', 'Since entering this stage'], ['job', 'Whole job (default)']];

export const GUARDS: Record<string, TypeSpec> = {
  requiredFields: { label: 'Job fields filled in', make: (c) => ({ type: 'requiredFields', fields: [jobFieldOptions(c)[0]?.[0] ?? 'notes'] }), fields: [
    { name: 'fields', label: 'Job fields that must be filled in (the step asks for any that are empty)', kind: 'multi', options: 'jobFields' }] },
  requiredInput: { label: 'Ask the person for input', make: () => ({ type: 'requiredInput', fields: ['reason'] }), fields: [{ name: 'fields', label: 'Inputs asked for (comma separated)', kind: 'csv' }] },
  noOpenHolds: { label: 'No open holds', make: () => ({ type: 'noOpenHolds' }), fields: [{ name: 'holdTypes', label: 'Only these hold types (comma separated, blank = all)', kind: 'csv' }] },
  tasksComplete: { label: 'All tasks done', make: () => ({ type: 'tasksComplete' }), fields: [
    { name: 'scope', label: 'Which tasks', kind: 'select', options: [['stage', 'This stage (default)'], ['job', 'Whole job']], none: 'This stage (default)' },
    { name: 'department', label: 'Only this department', kind: 'select', options: 'departments', none: 'Any department' }] },
  fieldIn: { label: 'Job field has one of these values', make: () => ({ type: 'fieldIn', field: 'priority', values: ['high'] }), fields: [
    { name: 'field', label: 'Job field', kind: 'text' }, { name: 'values', label: 'Allowed values (comma separated)', kind: 'values' }] },
  hasLocation: { label: 'Job has a location', make: () => ({ type: 'hasLocation' }) },
  assignedOrg: { label: 'Job is assigned to an organization', make: () => ({ type: 'assignedOrg' }) },
  hasAssignment: { label: 'A crew is booked', make: () => ({ type: 'hasAssignment' }) },
  formSubmitted: { label: 'Form submitted', make: (c) => ({ type: 'formSubmitted', form: c.forms[0]?.key ?? 'form' }), fields: [
    { name: 'form', label: 'Form', kind: 'select', options: 'forms', required: true },
    { name: 'scope', label: 'Counted over', kind: 'select', options: SCOPE_STAGE, none: 'Whole job (default)' }] },
  attachments: { label: 'Attachments added', make: () => ({ type: 'attachments', min: 1 }), fields: [
    { name: 'min', label: 'At least', kind: 'int', min: 1, required: true },
    { name: 'kind', label: 'Kind', kind: 'select', options: pairs(ATTACHMENT_KINDS), none: 'Any kind' },
    { name: 'tag', label: 'Tag', kind: 'text', optional: true },
    { name: 'scope', label: 'Counted over', kind: 'select', options: SCOPE_STAGE, none: 'Whole job (default)' }] },
  dependenciesComplete: { label: 'Every job it depends on is done', make: () => ({ type: 'dependenciesComplete' }) },
  childrenComplete: { label: 'Child jobs finished', make: () => ({ type: 'childrenComplete' }), fields: [
    { name: 'jobTypes', label: 'Only these job types (none checked = all)', kind: 'multi', options: 'jobTypes' },
    { name: 'min', label: 'At least this many done', kind: 'int', min: 0 }] },
  usageRecorded: { label: 'Time & material recorded', make: () => ({ type: 'usageRecorded' }), fields: [
    { name: 'kind', label: 'Kind', kind: 'select', options: pairs(USAGE_KINDS), none: 'Any kind' },
    { name: 'code', label: 'Code', kind: 'text', optional: true },
    { name: 'min', label: 'At least', kind: 'int', min: 1 }] },
  usageReviewed: { label: 'Time & material reviewed', make: () => ({ type: 'usageReviewed' }) },
};

export const ACTIONS: Record<string, TypeSpec> = {
  createTask: { label: 'Create a task', make: (c) => ({ type: 'createTask', department: c.departments[0]?.key ?? 'dispatch', title: 'New task' }), fields: [
    { name: 'department', label: 'Department', kind: 'select', options: 'departments', required: true },
    { name: 'title', label: 'Title', kind: 'text', required: true },
    { name: 'description', label: 'Description', kind: 'textarea' },
    { name: 'dueInHours', label: 'Due in (hours)', kind: 'number' }] },
  addHold: { label: 'Put the job on hold', make: () => ({ type: 'addHold', holdType: 'permit' }), fields: [
    { name: 'holdType', label: 'Hold type (key)', kind: 'text', required: true },
    { name: 'reason', label: 'Reason', kind: 'text', optional: true },
    { name: 'ownerDepartment', label: 'Owned by', kind: 'select', options: 'departments', none: 'Nobody in particular' },
    { name: 'expectedClearInHours', label: 'Expected to clear in (hours)', kind: 'number' }] },
  clearHolds: { label: 'Clear holds', make: () => ({ type: 'clearHolds' }), fields: [
    { name: 'holdTypes', label: 'Only these hold types (comma separated, blank = all)', kind: 'csv' },
    { name: 'note', label: 'Note', kind: 'text', optional: true }] },
  cancelOpenTasks: { label: 'Cancel open tasks', make: () => ({ type: 'cancelOpenTasks' }) },
  send: { label: 'Send to…', make: (c) => ({ type: 'send', target: c.targets[0]?.key ?? 'target' }), fields: [
    { name: 'target', label: 'Send the job to', kind: 'select', options: 'targets', required: true },
    { name: 'note', label: 'Note', kind: 'text', optional: true }] },
  notify: { label: 'Notify people', make: () => ({ type: 'notify', to: { assignedCrew: true }, message: '{number} {title} is now {stage}' }), custom: 'notify' },
  createChildJobs: { label: 'Create child jobs', make: (c) => ({ type: 'createChildJobs', jobs: [{ key: 'child', jobType: c.jobTypes[0]?.key ?? 'job', title: 'Child job' }] }), custom: 'children' },
};

export const uniqueKey = (base: string, taken: Set<string>): string => { let k = base, i = 2; while (taken.has(k)) k = `${base}_${i++}`; return k; };
export const rolePairs = (extra: string[] = []): [string, string][] => ROLE_LIST.concat(extra.filter((r) => !ROLE_LIST.includes(r))).map((r) => [r, humanize(r)]);
export const priorityPairs = (): [string, string][] => pairs(PRIORITIES);
export const categoryPairs = (): [string, string][] => pairs(CATEGORIES);
