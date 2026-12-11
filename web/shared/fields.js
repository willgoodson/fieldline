// Typed field prompts built from JSON Schema: job fields a step still needs, field forms, and "Edit job details".
// Used by the dispatch board and the field app. Both pages have the same dialog: #form-dialog with #dynamic-form,
// #form-title, #form-fields and #form-error.
import { $, el, humanize } from './app.js';

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = value;
}
/** The schema of a (possibly dotted) field path inside an object schema. */
export function propAt(schema, path) {
  let p = schema;
  for (const k of path.split('.')) p = p?.properties?.[k];
  return p ?? {};
}

const cap = (t) => t.replace(/^./, (c) => c.toUpperCase());
const optionLabel = (o, labels) => labels?.[o] ?? cap(humanize(String(o)));

/**
 * One field spec from a JSON Schema property. Types: boolean, enum, integer, number, date, datetime, text, textarea,
 * rows (an array of flat objects, edited as a table), list (array of strings), json (anything else).
 */
export function fieldSpec(name, p = {}, { label, required = false, widget, optionLabels } = {}) {
  const base = { name, label: label ?? p.title ?? cap(humanize(name.split('.').at(-1))), required, help: p.description };
  if (p.type === 'boolean') return { ...base, type: 'boolean' };
  if (p.enum) return { ...base, type: 'enum', options: p.enum, optionLabels: optionLabels ?? p['x-labels'] };
  if (p.type === 'integer' || p.type === 'number') return { ...base, type: p.type, min: p.minimum, max: p.maximum };
  if (p.format === 'date') return { ...base, type: 'date' };
  if (p.format === 'date-time') return { ...base, type: 'datetime' };
  if (p.type === 'array' && p.items?.type === 'object' && p.items.properties) {
    return { ...base, type: 'rows', columns: Object.entries(p.items.properties).map(([k, sp]) => fieldSpec(k, sp, { required: p.items.required?.includes(k) })), minItems: p.minItems };
  }
  if (p.type === 'array' && (p.items?.type === 'string' || p.items?.enum)) return { ...base, type: 'list' };
  if (p.type === 'array' || p.type === 'object') return { ...base, type: 'json' };
  return { ...base, type: widget === 'textarea' || (p.maxLength ?? 0) > 200 ? 'textarea' : 'text', minLength: p.minLength, pattern: p.pattern };
}

/** Specs for every property of an object schema, in ui.order when given. */
export function fieldsFromSchema(schema, ui = {}) {
  const required = new Set(schema.required ?? []);
  const props = Object.entries(schema.properties ?? {});
  const order = ui.order ?? [];
  props.sort(([a], [b]) => (order.includes(a) ? order.indexOf(a) : 1e6) - (order.includes(b) ? order.indexOf(b) : 1e6));
  return props.map(([name, p]) => fieldSpec(name, p, {
    label: ui.labels?.[name], required: required.has(name), widget: ui.widgets?.[name], optionLabels: ui.optionLabels?.[name],
  }));
}

const pad = (n) => String(n).padStart(2, '0');
const localDateTime = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

function scalarControl(f, value, nameAttr = f.name) {
  switch (f.type) {
    case 'boolean':
      return el('select', { name: nameAttr, required: f.required },
        el('option', { value: '' }, '—'),
        el('option', { value: 'true', selected: value === true }, 'Yes'),
        el('option', { value: 'false', selected: value === false }, 'No'));
    case 'enum':
      return el('select', { name: nameAttr, required: f.required }, el('option', { value: '' }, '—'),
        ...f.options.map((o) => el('option', { value: JSON.stringify(o), selected: value === o }, optionLabel(o, f.optionLabels))));
    case 'integer': case 'number':
      return el('input', { name: nameAttr, type: 'number', inputmode: 'decimal', step: f.type === 'integer' ? 1 : 'any', min: f.min, max: f.max, required: f.required, value: value ?? '' });
    case 'date':
      return el('input', { name: nameAttr, type: 'date', required: f.required, value: value ?? '' });
    case 'datetime':
      return el('input', { name: nameAttr, type: 'datetime-local', required: f.required, value: value ? localDateTime(new Date(value)) : '' });
    case 'textarea':
      return el('textarea', { name: nameAttr, rows: 3, required: f.required }, value ?? '');
    default:
      return el('input', { name: nameAttr, type: 'text', required: f.required, minlength: f.minLength, pattern: f.pattern, value: value ?? '' });
  }
}

function readScalar(f, raw) {
  if (raw === '' || raw == null) return undefined;
  switch (f.type) {
    case 'boolean': return raw === 'true';
    case 'enum': return JSON.parse(raw);
    case 'integer': case 'number': return Number(raw);
    case 'datetime': return new Date(raw).toISOString();
    default: return raw;
  }
}

function rowsControl(f, value) {
  const body = el('tbody');
  const addRow = (row = {}) => {
    const i = body.children.length;
    body.append(el('tr', {}, ...f.columns.map((c) => el('td', {}, scalarControl({ ...c, required: false }, row[c.name] ?? (c.name === 'fiber' && !row.fiber ? i + 1 : undefined), `${f.name}[].${c.name}`))),
      el('td', {}, el('button', { type: 'button', class: 'small', 'aria-label': 'Remove row', onclick: (e) => e.target.closest('tr').remove() }, '✕'))));
  };
  for (const r of Array.isArray(value) ? value : []) addRow(r);
  if (!body.children.length) addRow();
  return el('div', { class: 'rows-field', 'data-rows': f.name },
    el('table', {}, el('thead', {}, el('tr', {}, ...f.columns.map((c) => el('th', {}, c.label)), el('th'))), body),
    el('button', { type: 'button', class: 'small', onclick: () => addRow() }, '+ Add row'));
}

function readRows(form, f) {
  const out = [];
  for (const tr of form.querySelectorAll(`[data-rows="${CSS.escape(f.name)}"] tbody tr`)) {
    const row = {};
    for (const c of f.columns) {
      const v = readScalar(c, tr.querySelector(`[name="${CSS.escape(`${f.name}[].${c.name}`)}"]`)?.value);
      if (v !== undefined) row[c.name] = v;
    }
    if (Object.keys(row).length) out.push(row);
  }
  return out;
}

/** The label + control for one field, prefilled with `value`. */
export function fieldControl(f, value) {
  const label = el('span', {}, f.label, f.required ? el('span', { class: 'req', title: 'Required' }, ' *') : null);
  if (f.type === 'rows') return el('div', { class: 'field' }, label, rowsControl(f, value));
  if (f.type === 'list') return el('label', {}, label, el('input', { name: f.name, type: 'text', placeholder: 'Separate with commas', required: f.required, value: Array.isArray(value) ? value.join(', ') : '' }));
  if (f.type === 'json') return el('label', {}, label, el('textarea', { name: f.name, rows: 4, required: f.required, spellcheck: 'false' }, value === undefined ? '' : JSON.stringify(value, null, 2)));
  return el('label', {}, label, scalarControl(f, value), f.help ? el('span', { class: 'muted small' }, f.help) : null);
}

/** Reads the values back; nested names (a.b) become nested objects. Throws an Error with a readable message. */
export function readFields(form, fields) {
  const values = {};
  for (const f of fields) {
    let v;
    if (f.type === 'rows') {
      v = readRows(form, f);
      if (!v.length) v = undefined;
      if (f.required && !v) throw new Error(`${f.label}: add at least one row`);
    } else {
      const raw = form.elements[f.name]?.value;
      if (f.type === 'list') v = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      else if (f.type === 'json') {
        try { v = raw ? JSON.parse(raw) : undefined; } catch { throw new Error(`${f.label}: not valid JSON`); }
      } else v = readScalar(f, raw);
    }
    if (v !== undefined) setPath(values, f.name, v);
  }
  return values;
}

/**
 * Opens the shared dialog with these fields and resolves with the values, or null if cancelled.
 * `initial` prefills (an object keyed by field path). `okLabel` names the button.
 */
export function askFields(title, fields, { initial = {}, intro, okLabel } = {}) {
  const dialog = $('#form-dialog');
  const form = $('#dynamic-form');
  $('#form-title').textContent = title;
  $('#form-error').textContent = '';
  const ok = form.querySelector('button[value="ok"]');
  const okText = ok?.textContent;
  if (ok && okLabel) ok.textContent = okLabel;
  $('#form-fields').replaceChildren(...(intro ? [el('p', { class: 'muted small' }, intro)] : []), ...fields.map((f) => fieldControl(f, getPath(initial, f.name))));
  return new Promise((resolve) => {
    const finish = (v) => {
      if (ok) ok.textContent = okText;
      dialog.onclose = null;
      resolve(v);
    };
    form.onsubmit = (e) => {
      if (e.submitter?.value !== 'ok') return;
      e.preventDefault();
      try {
        const values = readFields(form, fields);
        dialog.close();
        finish(values);
      } catch (err) {
        $('#form-error').textContent = err.message;
      }
    };
    dialog.onclose = () => finish(null);
    dialog.showModal();
  });
}

// ---------------------------------------------------------------------------
// Workflow steps that only need fields filled in
// ---------------------------------------------------------------------------

const FILLABLE = ['requiredInput', 'requiredFields'];

/** Fields a blocked step is still waiting for, when that is all it is waiting for. Null when something else blocks it. */
export function fieldsStepNeeds(t) {
  if (t.allowed || !t.failures.length || !t.failures.every((f) => FILLABLE.includes(f.guard))) return null;
  return [...new Set(t.failures.flatMap((f) => f.details?.missing ?? []))];
}

/** Specs for the fields a step needs, typed from the job type's schema. */
export const stepFieldSpecs = (names, jobTypeSchema) =>
  names.map((n) => fieldSpec(n, propAt(jobTypeSchema ?? {}, n), { required: true }));

/** Readable reason for a failed guard: names fields by label instead of key. */
export function failureText(f, jobTypeSchema) {
  if (FILLABLE.includes(f.guard) && f.details?.missing) {
    const names = f.details.missing.map((n) => fieldSpec(n, propAt(jobTypeSchema ?? {}, n)).label);
    return `Needs: ${names.join(', ')}`;
  }
  return f.message;
}
