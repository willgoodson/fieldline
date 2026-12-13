// Pure conversion between a JSON Schema (plus form `ui` hints) and the field list the field builder edits.
// No DOM and no imports, so it runs in the browser and in vitest alike.
//
// Round trip rule: schemaToModel → modelToSchema gives back the same schema and ui. Keywords the builder does not
// manage (pattern, default, minLength, additionalProperties, ...) are kept as they were, and a property the builder
// cannot show (a list of strings, a nested object) passes through untouched as an "other" field.

/** Builder field types, in the order the type menu lists them. */
export const FIELD_TYPES = [
  { type: 'text', label: 'Text' },
  { type: 'textarea', label: 'Long text' },
  { type: 'number', label: 'Number' },
  { type: 'integer', label: 'Whole number' },
  { type: 'boolean', label: 'Yes / no' },
  { type: 'choice', label: 'Choice' },
  { type: 'date', label: 'Date' },
  { type: 'datetime', label: 'Date and time' },
  { type: 'rows', label: 'Table of rows' },
];
/** Types a table column can have (no tables inside tables). */
export const COLUMN_TYPES = FIELD_TYPES.filter((t) => t.type !== 'rows');

const KEY_RE = /^[a-z][a-z0-9_]*$/;
const LONG_TEXT = 200; // fields.js shows a string with maxLength over this as a long text box
const DEFAULT_LONG_MAX = 2000;

const humanize = (s) => String(s ?? '').replaceAll('_', ' ');
const cap = (t) => t.replace(/^./, (c) => c.toUpperCase());
/** The label fields.js shows when none is set. */
export const autoLabel = (key) => cap(humanize(key));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const omit = (obj, keys) => Object.fromEntries(Object.entries(obj ?? {}).filter(([k]) => !keys.includes(k)));

/** A field key from a label: "Loss (dB)" → "loss_db". */
export function keyFromLabel(label) {
  const k = String(label ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  return !k ? '' : /^[0-9]/.test(k) ? `f_${k}` : k;
}

// Keywords each builder type writes itself. Everything else on a property is kept in `extra`.
const MANAGED = {
  text: ['type', 'title', 'description'],
  textarea: ['type', 'title', 'description', 'maxLength'],
  number: ['type', 'title', 'description', 'minimum', 'maximum'],
  integer: ['type', 'title', 'description', 'minimum', 'maximum'],
  boolean: ['type', 'title', 'description'],
  choice: ['enum', 'x-labels', 'title', 'description'], // a choice's own `type` (if any) stays in extra
  date: ['type', 'format', 'title', 'description'],
  datetime: ['type', 'format', 'title', 'description'],
  rows: ['type', 'items', 'minItems', 'title', 'description'],
};
/** Keywords that only make sense for one type: dropped when a field changes type. */
const TYPE_SPECIFIC = ['type', 'format', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'items', 'minItems', 'maxItems', 'uniqueItems', 'enum', 'const', 'x-labels', 'default', 'examples'];

/** Which builder type a schema property is, or 'other' when the builder can't show it. */
export function detectType(p, { inColumn = false } = {}) {
  if (!isObj(p)) return 'other';
  if (Array.isArray(p.enum) && p.enum.length && (p.enum.every((v) => typeof v === 'string') || p.enum.every((v) => typeof v === 'number'))) return 'choice';
  if (p.enum !== undefined || p.const !== undefined || p.anyOf || p.oneOf || p.allOf || p.$ref) return 'other';
  if (p.type === 'boolean') return 'boolean';
  if (p.type === 'integer') return 'integer';
  if (p.type === 'number') return 'number';
  if (p.type === 'string') {
    if (p.format === 'date') return 'date';
    if (p.format === 'date-time') return 'datetime';
    return (p.maxLength ?? 0) > LONG_TEXT ? 'textarea' : 'text';
  }
  if (!inColumn && p.type === 'array' && isObj(p.items) && p.items.type === 'object' && isObj(p.items.properties)
    && Object.values(p.items.properties).every((c) => detectType(c, { inColumn: true }) !== 'other')) return 'rows';
  return 'other';
}

/** Option labels fields.js would show: ui.optionLabels, else x-labels. */
function optionsOf(p, uiLabels) {
  const labels = uiLabels ?? p['x-labels'] ?? {};
  return p.enum.map((v) => ({ value: v, label: labels[v] ?? '' }));
}

/**
 * One builder field from a property. `ctx` says where labels live:
 *   uiLabel / uiWidget / uiOptionLabels: this field's entries in the form's ui (forms only)
 *   column: true for a table column (labels always in `title`, option labels in `x-labels`)
 */
function propToField(key, p, required, ctx = {}) {
  let type = detectType(p, { inColumn: ctx.column });
  if (type === 'text' && ctx.uiWidget === 'textarea') type = 'textarea';
  const f = {
    key, type, required,
    label: ctx.uiLabel ?? p?.title ?? '',
    help: p?.description ?? '',
    // Where the label and option labels came from, so they are written back to the same place.
    labelIn: ctx.uiLabel !== undefined ? 'ui' : p?.title !== undefined ? 'title' : null,
    optionLabelsIn: ctx.uiOptionLabels !== undefined ? 'ui' : p?.['x-labels'] !== undefined ? 'x-labels' : null,
    widgetInUi: ctx.uiWidget !== undefined,
    uiWidget: ctx.uiWidget,
    keyOrder: isObj(p) ? Object.keys(p) : [],
  };
  if (type === 'other') return { ...f, raw: clone(p), extra: {} };
  f.extra = clone(omit(p, MANAGED[type]));
  if (type === 'number' || type === 'integer') {
    f.min = p.minimum;
    f.max = p.maximum;
  }
  if (type === 'textarea') f.maxLength = p.maxLength;
  if (type === 'choice') {
    f.options = optionsOf(p, ctx.uiOptionLabels);
    f.optionType = p.enum.every((v) => typeof v === 'number') ? (p.enum.every(Number.isInteger) ? 'integer' : 'number') : 'string';
  }
  if (type === 'rows') {
    const req = new Set(p.items.required ?? []);
    f.minItems = p.minItems;
    f.columns = Object.entries(p.items.properties).map(([k, c]) => propToField(k, c, req.has(k), { column: true }));
    f.itemsExtra = clone(omit(p.items, ['type', 'properties', 'required']));
    f.itemsHadRequired = Array.isArray(p.items.required);
    f.itemsRequiredOrder = [...req];
    f.itemsKeyOrder = Object.keys(p.items);
  }
  return f;
}

/**
 * A schema (and, for forms, its ui hints) as an editable model.
 * `labels`: 'ui' for form templates (labels in ui.labels, like the seeded forms), 'title' for job-type fields
 * (no ui, so labels go in each property's `title`).
 */
export function schemaToModel(schema = { type: 'object' }, ui = {}, { labels = 'ui' } = {}) {
  schema = isObj(schema) ? schema : { type: 'object' };
  ui = isObj(ui) ? ui : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const order = Array.isArray(ui.order) ? ui.order : [];
  const props = Object.entries(isObj(schema.properties) ? schema.properties : {});
  // Same order fields.js shows them in: ui.order first, the rest as written.
  props.sort(([a], [b]) => (order.includes(a) ? order.indexOf(a) : 1e6) - (order.includes(b) ? order.indexOf(b) : 1e6));
  const fields = props.map(([key, p]) => propToField(key, p, required.has(key), {
    uiLabel: ui.labels?.[key], uiWidget: ui.widgets?.[key], uiOptionLabels: ui.optionLabels?.[key],
  }));
  return {
    labels,
    fields,
    schemaExtra: clone(omit(schema, ['type', 'properties', 'required'])),
    hadProperties: isObj(schema.properties),
    hadRequired: Array.isArray(schema.required),
    // Original key orders, so an unchanged schema comes back byte for byte (order shown is ui.order or field order).
    requiredOrder: [...required],
    propOrder: Object.keys(isObj(schema.properties) ? schema.properties : {}),
    keyOrder: Object.keys(schema),
    uiKeyOrder: Object.keys(ui),
    uiExtra: clone(omit(ui, ['order', 'labels', 'widgets', 'optionLabels'])),
    hadOrder: Array.isArray(ui.order),
    // ui entries for keys that are not properties: kept so nothing is lost.
    uiOrphans: {
      labels: omit(ui.labels, props.map(([k]) => k)),
      widgets: omit(ui.widgets, props.map(([k]) => k)),
      optionLabels: omit(ui.optionLabels, props.map(([k]) => k)),
    },
  };
}

const num = (v) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? undefined : Number(v));
const put = (o, k, v) => { if (v !== undefined && v !== '') o[k] = v; };

function optionValue(v, optionType) {
  if (optionType === 'string') return String(v);
  const n = Number(v);
  return Number.isFinite(n) ? n : String(v);
}

/** One property (plus its ui bits) from a builder field. */
function fieldToProp(f, mode, { column = false } = {}) {
  const ui = {};
  if (f.type === 'other') {
    const p = clone(f.raw) ?? {};
    labelInto(f, p, ui, mode, column);
    if (f.help) p.description = f.help; else delete p.description;
    return { prop: p, ui };
  }
  const p = {};
  switch (f.type) {
    case 'text': p.type = 'string'; break;
    case 'textarea':
      p.type = 'string';
      // Forms mark long text with a ui widget; job types and table columns have no ui, so a maxLength over 200 says it.
      if (f.maxLength !== undefined) p.maxLength = f.maxLength;
      else if (!f.widgetInUi && (column || mode !== 'ui')) p.maxLength = DEFAULT_LONG_MAX;
      break;
    case 'number': case 'integer':
      p.type = f.type;
      put(p, 'minimum', num(f.min));
      put(p, 'maximum', num(f.max));
      break;
    case 'boolean': p.type = 'boolean'; break;
    case 'date': p.type = 'string'; p.format = 'date'; break;
    case 'datetime': p.type = 'string'; p.format = 'date-time'; break;
    case 'choice': {
      const optionType = f.optionType ?? 'string';
      p.enum = (f.options ?? []).map((o) => optionValue(o.value, optionType));
      const labels = {};
      for (const o of f.options ?? []) {
        const v = optionValue(o.value, optionType);
        if (o.label && (o.label !== autoLabel(String(v)) || f.optionLabelsIn)) labels[v] = o.label;
      }
      if (Object.keys(labels).length || f.optionLabelsIn) {
        if (f.optionLabelsIn === 'ui' || (!f.optionLabelsIn && mode === 'ui' && !column)) ui.optionLabels = labels;
        else p['x-labels'] = labels;
      }
      break;
    }
    case 'rows': {
      const items = { type: 'object', ...clone(f.itemsExtra ?? { additionalProperties: false }), properties: {} };
      const cols = f.columns ?? [];
      for (const c of cols) items.properties[c.key] = fieldToProp(c, mode, { column: true }).prop;
      const was = f.itemsRequiredOrder ?? [];
      const req = [...was.filter((k) => cols.some((c) => c.key === k && c.required)), ...cols.filter((c) => c.required && !was.includes(c.key)).map((c) => c.key)];
      if (req.length || f.itemsHadRequired) items.required = req;
      p.type = 'array';
      put(p, 'minItems', num(f.minItems));
      p.items = inOrder(items, f.itemsKeyOrder);
      break;
    }
    default: throw new Error(`unknown field type '${f.type}'`);
  }
  if (f.help) p.description = f.help;
  labelInto(f, p, ui, mode, column);
  if (!column) {
    if (f.widgetInUi) ui.widget = f.uiWidget;
    else if (f.type === 'textarea' && mode === 'ui' && f.maxLength === undefined) ui.widget = 'textarea';
  }
  return { prop: inOrder({ ...clone(f.extra ?? {}), ...p }, f.keyOrder), ui };
}

/** The object with keys in `order` first (as originally written), then the rest. */
function inOrder(obj, order = []) {
  const out = {};
  for (const k of order) if (k in obj) out[k] = obj[k];
  for (const k of Object.keys(obj)) if (!(k in out)) out[k] = obj[k];
  return out;
}

/** Writes the label where it came from; a new label goes in ui (forms) or title (job types, columns). */
function labelInto(f, p, ui, mode, column) {
  const label = (f.label ?? '').trim();
  if (f.labelIn === 'ui' && !column) { if (label) ui.label = label; return; }
  if (f.labelIn === 'title' || (f.labelIn === 'ui' && column)) { if (label) p.title = label; else delete p.title; return; }
  if (!label || label === autoLabel(f.key)) return;
  if (mode === 'ui' && !column) ui.label = label;
  else p.title = label;
}

/** The schema and ui hints for a model. Throws an Error naming the first problem (see problems()). */
export function modelToSchema(model) {
  const issues = problems(model.fields);
  if (issues.length) throw new Error(issues[0]);
  const mode = model.labels ?? 'ui';
  const properties = {};
  const required = [];
  const ui = { ...clone(model.uiExtra ?? {}) };
  const labels = { ...(model.uiOrphans?.labels ?? {}) };
  const widgets = { ...(model.uiOrphans?.widgets ?? {}) };
  const optionLabels = { ...(model.uiOrphans?.optionLabels ?? {}) };
  // With ui.order the order lives there, so properties keep their written order; without it, field order is the order.
  const byKey = new Map(model.fields.map((f) => [f.key, f]));
  const ordered = model.hadOrder
    ? [...(model.propOrder ?? []).filter((k) => byKey.has(k)).map((k) => byKey.get(k)), ...model.fields.filter((f) => !(model.propOrder ?? []).includes(f.key))]
    : model.fields;
  const reqOrder = model.requiredOrder ?? [];
  required.push(...reqOrder.filter((k) => byKey.get(k)?.required), ...model.fields.filter((f) => f.required && !reqOrder.includes(f.key)).map((f) => f.key));
  for (const f of ordered) {
    const { prop, ui: fu } = fieldToProp(f, mode);
    properties[f.key] = prop;
    if (fu.label !== undefined) labels[f.key] = fu.label;
    if (fu.widget !== undefined) widgets[f.key] = fu.widget;
    if (fu.optionLabels !== undefined) optionLabels[f.key] = fu.optionLabels;
  }
  let schema = { type: 'object', ...clone(model.schemaExtra ?? {}) };
  if (model.fields.length || model.hadProperties) schema.properties = properties;
  if (required.length || model.hadRequired) schema.required = required;
  schema = inOrder(schema, model.keyOrder);
  // The server stores schemas as jsonb, which does not keep property order, so a form keeps its field order in
  // ui.order. It is written when the form had one, or when the fields are no longer in their original order.
  const keys = model.fields.map((f) => f.key);
  const moved = keys.length > 1 && keys.join() !== (model.propOrder ?? []).join();
  if (model.hadOrder || (mode === 'ui' && moved)) ui.order = keys;
  if (Object.keys(labels).length) ui.labels = labels;
  if (Object.keys(widgets).length) ui.widgets = widgets;
  if (Object.keys(optionLabels).length) ui.optionLabels = optionLabels;
  return { schema, ui: inOrder(ui, model.uiKeyOrder) };
}

/** Readable problems with a field list (empty when it can be saved). */
export function problems(fields, where = '') {
  const out = [];
  const seen = new Set();
  fields.forEach((f, i) => {
    const name = `${where}${f.label?.trim() || f.key || `Field ${i + 1}`}`;
    if (!f.key) out.push(`${name}: give it a key`);
    else if (!KEY_RE.test(f.key)) out.push(`${name}: the key "${f.key}" must start with a letter and use only a–z, 0–9 and _`);
    else if (seen.has(f.key)) out.push(`${name}: the key "${f.key}" is used twice`);
    seen.add(f.key);
    if (f.type === 'choice') {
      const opts = (f.options ?? []).filter((o) => String(o.value).trim() !== '');
      if (!opts.length) out.push(`${name}: add at least one option`);
      const values = opts.map((o) => String(optionValue(o.value, f.optionType ?? 'string')));
      if (new Set(values).size !== values.length) out.push(`${name}: two options have the same value`);
      if ((f.optionType === 'number' || f.optionType === 'integer') && opts.some((o) => !Number.isFinite(Number(o.value)))) out.push(`${name}: options must be numbers`);
    }
    if ((f.type === 'number' || f.type === 'integer') && num(f.min) !== undefined && num(f.max) !== undefined && num(f.min) > num(f.max)) {
      out.push(`${name}: the minimum is above the maximum`);
    }
    if (f.type === 'rows') {
      if (!f.columns?.length) out.push(`${name}: add at least one column`);
      else out.push(...problems(f.columns, `${name} › `));
    }
  });
  return out;
}

/** A new, empty field of a type. */
export function newField(type = 'text', label = '') {
  const f = { key: keyFromLabel(label), label, type, required: false, help: '', labelIn: null, optionLabelsIn: null, widgetInUi: false, extra: {} };
  return withTypeDefaults(f);
}

function withTypeDefaults(f) {
  if (f.type === 'choice') {
    f.options ??= [{ value: '', label: '' }];
    f.optionType ??= 'string';
  }
  if (f.type === 'rows') {
    f.columns ??= [newField('text', 'Name')];
    f.itemsExtra ??= { additionalProperties: false };
    f.itemsHadRequired ??= false;
  }
  return f;
}

/** The field as another type: shared settings (key, label, help, required) carry over; type-only ones are dropped. */
export function changeType(f, type) {
  if (f.type === type) return f;
  const next = {
    key: f.key, label: f.label, required: f.required, help: f.help, type,
    labelIn: f.labelIn, optionLabelsIn: null, widgetInUi: false, extra: omit(f.extra ?? (f.type === 'other' ? omit(f.raw, ['title', 'description']) : {}), TYPE_SPECIFIC),
  };
  if (type === 'choice' && f.type === 'choice') Object.assign(next, { options: f.options, optionType: f.optionType });
  return withTypeDefaults(next);
}
