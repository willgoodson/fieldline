// Typed field prompts built from JSON Schema: the job fields a step still needs, "Edit details" and form answers.
// This file is the logic (specs, reading values back); FieldControl.vue draws one field and FieldsHost.vue is the
// dialog that `askFields()` (dialogs.ts) opens.
import { cap, humanize } from './format';

export interface JsonSchema {
  type?: string;
  title?: string;
  description?: string;
  format?: string;
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  pattern?: string;
  'x-labels'?: Record<string, string>;
}

/** The presentation hints a form template can carry next to its schema. */
export interface FieldUi {
  order?: string[];
  labels?: Record<string, string>;
  widgets?: Record<string, string>;
  optionLabels?: Record<string, Record<string, string>>;
}

export type FieldType = 'boolean' | 'enum' | 'integer' | 'number' | 'date' | 'datetime' | 'text' | 'textarea' | 'rows' | 'list' | 'json';

export interface FieldSpec {
  name: string;
  label: string;
  required: boolean;
  help?: string;
  type: FieldType;
  options?: unknown[];
  optionLabels?: Record<string, string>;
  min?: number;
  max?: number;
  minLength?: number;
  pattern?: string;
  columns?: FieldSpec[];
  minItems?: number;
}

/** What a control holds while it is being edited: text for inputs, a list of text cells for a rows table. */
export type RawValue = string | Record<string, string>[];
export type RawValues = Record<string, RawValue>;

export const getPath = (obj: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), obj);

function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
  o[keys[keys.length - 1] as string] = value;
}

/** The schema of a (possibly dotted) field path inside an object schema. */
export function propAt(schema: JsonSchema | null | undefined, path: string): JsonSchema {
  let p: JsonSchema | undefined = schema ?? undefined;
  for (const k of path.split('.')) p = p?.properties?.[k];
  return p ?? {};
}

export const optionLabel = (o: unknown, labels?: Record<string, string>): string => labels?.[String(o)] ?? cap(humanize(String(o)));

/**
 * One field spec from a JSON Schema property. Types: boolean, enum, integer, number, date, datetime, text, textarea,
 * rows (an array of flat objects, edited as a table), list (array of strings), json (anything else).
 */
export function fieldSpec(
  name: string,
  p: JsonSchema = {},
  { label, required = false, widget, optionLabels }: { label?: string; required?: boolean; widget?: string; optionLabels?: Record<string, string> } = {},
): FieldSpec {
  const base = { name, label: label ?? p.title ?? cap(humanize(name.split('.').at(-1))), required, help: p.description };
  if (p.type === 'boolean') return { ...base, type: 'boolean' };
  if (p.enum) return { ...base, type: 'enum', options: p.enum, optionLabels: optionLabels ?? p['x-labels'] };
  if (p.type === 'integer' || p.type === 'number') return { ...base, type: p.type, min: p.minimum, max: p.maximum };
  if (p.format === 'date') return { ...base, type: 'date' };
  if (p.format === 'date-time') return { ...base, type: 'datetime' };
  if (p.type === 'array' && p.items?.type === 'object' && p.items.properties) {
    const columns = Object.entries(p.items.properties).map(([k, sp]) => fieldSpec(k, sp, { required: p.items?.required?.includes(k) }));
    return { ...base, type: 'rows', columns, minItems: p.minItems };
  }
  if (p.type === 'array' && (p.items?.type === 'string' || p.items?.enum)) return { ...base, type: 'list' };
  if (p.type === 'array' || p.type === 'object') return { ...base, type: 'json' };
  return { ...base, type: widget === 'textarea' || (p.maxLength ?? 0) > 200 ? 'textarea' : 'text', minLength: p.minLength, pattern: p.pattern };
}

/** Specs for every property of an object schema, in ui.order when given. */
export function fieldsFromSchema(schema: JsonSchema, ui: FieldUi = {}): FieldSpec[] {
  const required = new Set(schema.required ?? []);
  const order = ui.order ?? [];
  const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : 1e6);
  return Object.entries(schema.properties ?? {})
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([name, p]) => fieldSpec(name, p, {
      label: ui.labels?.[name], required: required.has(name), widget: ui.widgets?.[name], optionLabels: ui.optionLabels?.[name],
    }));
}

const pad = (n: number) => String(n).padStart(2, '0');
/** An ISO instant as the local "YYYY-MM-DDTHH:mm" a datetime-local input wants. */
export const localDateTime = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Text for one scalar control, from a stored value. The "fiber" column of a row table defaults to its row number. */
export function scalarRaw(f: FieldSpec, value: unknown): string {
  if (value === undefined || value === null) return '';
  switch (f.type) {
    case 'boolean': return value === true ? 'true' : value === false ? 'false' : '';
    case 'enum': return JSON.stringify(value);
    case 'datetime': return value ? localDateTime(new Date(String(value))) : '';
    default: return String(value);
  }
}

/** The value for one scalar control's text; undefined when it is empty. */
export function scalarValue(f: FieldSpec, raw: string | undefined): unknown {
  if (raw === '' || raw == null) return undefined;
  switch (f.type) {
    case 'boolean': return raw === 'true';
    case 'enum': return JSON.parse(raw);
    case 'integer': case 'number': return Number(raw);
    case 'datetime': return new Date(raw).toISOString();
    default: return raw;
  }
}

/** What a control holds at the start, from the stored value. */
export function rawFrom(f: FieldSpec, value: unknown): RawValue {
  if (f.type === 'rows') {
    const cols = f.columns ?? [];
    const rows = (Array.isArray(value) ? value : []) as Record<string, unknown>[];
    const make = (row: Record<string, unknown>, i: number) => Object.fromEntries(cols.map((c) => [c.name, scalarRaw(c, row[c.name] ?? (c.name === 'fiber' && !row.fiber ? i + 1 : undefined))]));
    return rows.length ? rows.map(make) : [make({}, 0)];
  }
  if (f.type === 'list') return Array.isArray(value) ? value.join(', ') : '';
  if (f.type === 'json') return value === undefined ? '' : JSON.stringify(value, null, 2);
  return scalarRaw(f, value);
}

/** The values from what the controls hold; nested names (a.b) become nested objects. Throws an Error with a readable message. */
export function collectValues(fields: FieldSpec[], raws: RawValues): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const f of fields) {
    let v: unknown;
    const raw = raws[f.name];
    if (f.type === 'rows') {
      const out: Record<string, unknown>[] = [];
      for (const r of Array.isArray(raw) ? raw : []) {
        const row: Record<string, unknown> = {};
        for (const c of f.columns ?? []) {
          const cell = scalarValue(c, r[c.name]);
          if (cell !== undefined) row[c.name] = cell;
        }
        if (Object.keys(row).length) out.push(row);
      }
      v = out.length ? out : undefined;
      if (f.required && !v) throw new Error(`${f.label}: add at least one row`);
    } else {
      const text = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
      if (f.type === 'list') v = text ? text.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      else if (f.type === 'json') {
        try { v = text ? JSON.parse(text) : undefined; } catch { throw new Error(`${f.label}: not valid JSON`); }
      } else v = scalarValue(f, text);
    }
    if (v !== undefined) setPath(values, f.name, v);
  }
  return values;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function mergeDeep(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(b)) { const cur = a[k]; a[k] = isObj(v) && isObj(cur) ? mergeDeep(cur, v) : v; }
  return a;
}

/** What is in the controls right now, field by field, skipping any field that cannot be read yet (half-typed JSON) and ignoring "required". */
export function collectLoose(fields: FieldSpec[], raws: RawValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    try { mergeDeep(out, collectValues([{ ...f, required: false }], raws)); } catch { /* keep the rest */ }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Workflow steps that only need fields filled in
// ---------------------------------------------------------------------------

const FILLABLE = ['requiredInput', 'requiredFields'];

export interface GuardFailure { guard: string; message: string; details?: { missing?: string[]; [k: string]: unknown } }
export interface StepLike { allowed: boolean; failures: GuardFailure[] }

/** Fields a blocked step is still waiting for, when that is all it is waiting for. Null when something else blocks it. */
export function fieldsStepNeeds(t: StepLike): string[] | null {
  if (t.allowed || !t.failures.length || !t.failures.every((f) => FILLABLE.includes(f.guard))) return null;
  return [...new Set(t.failures.flatMap((f) => f.details?.missing ?? []))];
}

/** Specs for the fields a step needs, typed from the job type's schema. */
export const stepFieldSpecs = (names: string[], jobTypeSchema: JsonSchema | null | undefined): FieldSpec[] =>
  names.map((n) => fieldSpec(n, propAt(jobTypeSchema, n), { required: true }));

/** Readable reason for a failed guard: names fields by label instead of key. */
export function failureText(f: GuardFailure, jobTypeSchema: JsonSchema | null | undefined): string {
  if (FILLABLE.includes(f.guard) && f.details?.missing) {
    const names = f.details.missing.map((n) => fieldSpec(n, propAt(jobTypeSchema, n)).label);
    return `Needs: ${names.join(', ')}`;
  }
  return f.message;
}
