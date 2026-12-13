// Field builder: edit a JSON Schema for job fields or a form as a list of fields, with a live preview and a JSON view.
// Used by the Forms tab and the job type dialog. The schema <-> fields conversion lives in field-schema.js (pure, tested).
import { el } from '/shared/app.js';
import { fieldControl, fieldsFromSchema } from '/shared/fields.js';
import { COLUMN_TYPES, FIELD_TYPES, autoLabel, changeType, keyFromLabel, modelToSchema, newField, problems, schemaToModel } from './field-schema.js';

const typeLabel = (t) => FIELD_TYPES.find((x) => x.type === t)?.label ?? 'Advanced (JSON only)';

/**
 * createFieldBuilder({ labels: 'ui' | 'title', schema, ui, onChange }) → { root, getValue, setValue, isJsonMode }
 *   labels: 'ui' for forms (labels and long-text hints go in the form's ui), 'title' for job-type fields.
 *   getValue() returns { schema, ui } or throws an Error with a readable message.
 */
export function createFieldBuilder({ labels = 'ui', schema = { type: 'object' }, ui = {}, onChange = () => {} } = {}) {
  const withUi = labels === 'ui';
  let model = schemaToModel(schema, ui, { labels });
  let mode = 'fields';
  const open = new WeakSet();       // fields whose settings are expanded
  const keyTouched = new WeakSet(); // fields whose key was typed by hand (or came from a saved schema)
  const markSaved = () => { for (const f of model.fields) { keyTouched.add(f); for (const c of f.columns ?? []) keyTouched.add(c); } };
  markSaved();

  const list = el('div', { class: 'fb-list' });
  const probs = el('div', { class: 'fb-problems', role: 'status' });
  const preview = el('div', { class: 'fb-preview form-fields' });
  const schemaText = el('textarea', { class: 'fb-json', rows: 16, spellcheck: 'false', 'aria-label': 'JSON Schema' });
  const uiText = el('textarea', { class: 'fb-json', rows: 6, spellcheck: 'false', 'aria-label': 'Display hints (ui)' });
  const jsonError = el('p', { class: 'error', role: 'alert' });
  const btnFields = el('button', { type: 'button', 'aria-pressed': 'true', onclick: () => setMode('fields') }, 'Fields');
  const btnJson = el('button', { type: 'button', 'aria-pressed': 'false', onclick: () => setMode('json') }, 'JSON');

  const builderView = el('div', { class: 'fb-grid' },
    el('div', { class: 'fb-edit' },
      list,
      el('div', { class: 'fb-add' },
        el('button', { type: 'button', class: 'small', onclick: () => addField(model.fields) }, '+ Add field')),
      probs),
    el('div', { class: 'fb-side' }, el('h4', {}, 'Preview'), el('p', { class: 'muted small' }, 'What people filling it in will see.'), preview));
  const jsonView = el('div', { class: 'fb-jsonview', hidden: true },
    el('label', {}, 'JSON Schema', schemaText),
    withUi ? el('label', {}, 'Display hints (ui: order, labels, widgets, optionLabels)', uiText) : null,
    el('p', { class: 'muted small' }, 'For advanced edits. Keywords the field view does not show are kept as they are.'),
    jsonError);
  schemaText.addEventListener('input', () => { jsonError.textContent = ''; onChange(); });
  uiText.addEventListener('input', () => { jsonError.textContent = ''; onChange(); });

  // The builder is its own (DOM-created) form, so its inputs and the preview's never join the page's form:
  // otherwise a field keyed "key" or "name" would shadow form.key / form.name in the dialog around it.
  const root = el('form', { class: 'field-builder', novalidate: true, onsubmit: (e) => e.preventDefault() },
    el('div', { class: 'mode-toggle', role: 'group', 'aria-label': 'Field editor view' }, btnFields, btnJson),
    builderView, jsonView);

  // ---------------------------------------------------------------------------

  function changed({ rebuild = false } = {}) {
    if (rebuild) renderList();
    renderPreview();
    onChange();
  }

  function renderPreview() {
    const issues = problems(model.fields);
    probs.replaceChildren(...issues.map((p) => el('div', { class: 'bad' }, p)));
    if (issues.length) {
      preview.replaceChildren(el('p', { class: 'muted small' }, 'Fix the problems on the left to see the preview.'));
      return;
    }
    const { schema: s, ui: u } = modelToSchema(model);
    const specs = fieldsFromSchema(s, withUi ? u : {});
    preview.replaceChildren(...(specs.length ? specs.map((f) => fieldControl(f)) : [el('p', { class: 'muted small' }, 'No fields yet.')]));
  }

  let lastAdded = null; // the card to focus after the list is rebuilt
  function addField(fields) {
    const f = newField('text', '');
    fields.push(f);
    open.add(f);
    lastAdded = f;
    changed({ rebuild: true });
    root.querySelector('[data-fb-new="1"] input[name="label"]')?.focus();
  }

  function move(fields, i, d) {
    const j = i + d;
    if (j < 0 || j >= fields.length) return;
    [fields[i], fields[j]] = [fields[j], fields[i]];
    changed({ rebuild: true });
  }

  function renderList() {
    list.replaceChildren(...(model.fields.length
      ? model.fields.map((f, i) => fieldCard(f, model.fields, i, false))
      : [el('p', { class: 'muted small fb-empty' }, 'No fields yet. Add one below.')]));
    lastAdded = null;
  }

  /** One field: a summary line that opens its settings. */
  function fieldCard(f, fields, i, isColumn) {
    const summary = el('span', { class: 'fb-sum' });
    const paint = () => summary.replaceChildren(
      el('strong', {}, f.label?.trim() || (f.key ? autoLabel(f.key) : 'New field')),
      el('span', { class: 'muted small' }, ` · ${typeLabel(f.type)}${f.key ? ` · ${f.key}` : ''}`),
      ...(f.required ? [el('span', { class: 'fb-req' }, 'required')] : []));
    paint();
    const body = el('div', { class: 'fb-body', hidden: !open.has(f) });
    const toggle = el('button', {
      type: 'button', class: 'fb-toggle', 'aria-expanded': String(open.has(f)),
      onclick: () => {
        const show = body.hidden;
        body.hidden = !show;
        toggle.setAttribute('aria-expanded', String(show));
        if (show) open.add(f); else open.delete(f);
      },
    }, summary);
    const what = isColumn ? 'column' : 'field';
    const card = el('div', { class: `fb-card${isColumn ? ' fb-col' : ''}`, 'data-fb-new': f === lastAdded ? '1' : null },
      el('div', { class: 'fb-head' }, toggle,
        el('span', { class: 'fb-btns' },
          el('button', { type: 'button', class: 'small', title: `Move ${what} up`, 'aria-label': `Move ${what} up`, disabled: i === 0, onclick: () => move(fields, i, -1) }, '↑'),
          el('button', { type: 'button', class: 'small', title: `Move ${what} down`, 'aria-label': `Move ${what} down`, disabled: i === fields.length - 1, onclick: () => move(fields, i, 1) }, '↓'),
          el('button', { type: 'button', class: 'small danger', onclick: () => { fields.splice(i, 1); changed({ rebuild: true }); } }, `Remove ${what}`))),
      body);
    body.append(...fieldSettings(f, isColumn, () => { paint(); changed(); }).filter(Boolean));
    return card;
  }

  /** The inputs for one field's settings. `soft()` refreshes the preview without rebuilding (keeps focus). */
  function fieldSettings(f, isColumn, soft) {
    const keyInput = el('input', { name: 'key', value: f.key, pattern: '^[a-z][a-z0-9_]*$', spellcheck: 'false', autocomplete: 'off' });
    const labelInput = el('input', { name: 'label', value: f.label ?? '', placeholder: f.key ? autoLabel(f.key) : 'e.g. Loss (dB)', autocomplete: 'off' });
    labelInput.addEventListener('input', () => {
      f.label = labelInput.value;
      if (!keyTouched.has(f)) { f.key = keyFromLabel(f.label); keyInput.value = f.key; }
      soft();
    });
    keyInput.addEventListener('input', () => { keyTouched.add(f); f.key = keyInput.value.trim(); labelInput.placeholder = f.key ? autoLabel(f.key) : ''; soft(); });
    const types = isColumn ? COLUMN_TYPES : FIELD_TYPES;
    const typeSelect = el('select', { name: 'type', onchange: (e) => replaceField(f, changeType(f, e.target.value)) },
      ...types.map((t) => el('option', { value: t.type, selected: t.type === f.type }, t.label)),
      f.type === 'other' ? el('option', { value: 'other', selected: true }, 'Advanced (JSON only)') : null);
    const required = el('input', { type: 'checkbox', name: 'required', checked: f.required, onchange: (e) => { f.required = e.target.checked; soft(); } });
    const help = el('input', { name: 'help', value: f.help ?? '', placeholder: 'Shown under the field', oninput: (e) => { f.help = e.target.value; soft(); } });

    const out = [
      el('div', { class: 'fb-row' }, el('label', {}, 'Label', labelInput), el('label', {}, 'Key', keyInput)),
      el('div', { class: 'fb-row' }, el('label', {}, 'Type', typeSelect), el('label', { class: 'inline fb-check' }, required, 'Required')),
      isColumn ? null : el('label', {}, 'Help text', help),
    ];
    if (f.type === 'number' || f.type === 'integer') {
      const step = f.type === 'integer' ? 1 : 'any';
      out.push(el('div', { class: 'fb-row' },
        el('label', {}, 'Minimum', el('input', { type: 'number', step, value: f.min ?? '', oninput: (e) => { f.min = e.target.value === '' ? undefined : Number(e.target.value); soft(); } })),
        el('label', {}, 'Maximum', el('input', { type: 'number', step, value: f.max ?? '', oninput: (e) => { f.max = e.target.value === '' ? undefined : Number(e.target.value); soft(); } }))));
    }
    if (f.type === 'choice') out.push(optionsEditor(f, soft));
    if (f.type === 'rows') {
      const cols = el('div', { class: 'fb-cols' });
      const paintCols = () => cols.replaceChildren(...f.columns.map((c, i) => fieldCard(c, f.columns, i, true)));
      paintCols();
      out.push(
        el('label', {}, 'Minimum rows', el('input', { type: 'number', min: 0, step: 1, value: f.minItems ?? '', oninput: (e) => { f.minItems = e.target.value === '' ? undefined : Number(e.target.value); soft(); } })),
        el('div', { class: 'fb-sub' }, el('h4', {}, 'Columns'), cols,
          el('button', { type: 'button', class: 'small', onclick: () => addField(f.columns) }, '+ Add column')));
    }
    if (f.type === 'other') {
      out.push(el('p', { class: 'muted small' }, 'This field uses JSON Schema the field view cannot edit. It is kept as it is; switch to JSON to change it, or pick a type above to replace it.'));
    }
    return out;
  }

  function optionsEditor(f, soft) {
    const rows = el('div', { class: 'fb-options' });
    const paint = () => rows.replaceChildren(...f.options.map((o, i) => el('div', { class: 'fb-option' },
      el('input', { 'aria-label': 'Value', placeholder: 'Value (stored)', value: o.value ?? '', spellcheck: 'false', oninput: (e) => { o.value = e.target.value; soft(); } }),
      el('input', { 'aria-label': 'Label', placeholder: o.value !== '' ? autoLabel(String(o.value)) : 'Label (shown)', value: o.label ?? '', oninput: (e) => { o.label = e.target.value; soft(); } }),
      el('button', { type: 'button', class: 'small', 'aria-label': 'Remove option', title: 'Remove option', onclick: () => { f.options.splice(i, 1); paint(); soft(); } }, '✕'))));
    paint();
    const numeric = el('select', { 'aria-label': 'Option values are', onchange: (e) => { f.optionType = e.target.value; soft(); } },
      el('option', { value: 'string', selected: f.optionType === 'string' }, 'Values are text'),
      el('option', { value: 'number', selected: f.optionType === 'number' }, 'Values are numbers'),
      el('option', { value: 'integer', selected: f.optionType === 'integer' }, 'Values are whole numbers'));
    return el('div', { class: 'fb-sub' },
      el('div', { class: 'fb-sub-head' }, el('h4', {}, 'Options'), numeric),
      rows,
      el('button', { type: 'button', class: 'small', onclick: () => { f.options.push({ value: '', label: '' }); paint(); soft(); } }, '+ Add option'));
  }

  function replaceField(f, next) {
    const swap = (fields) => {
      const i = fields.indexOf(f);
      if (i >= 0) { fields[i] = next; return true; }
      return fields.some((x) => x.columns && swap(x.columns));
    };
    swap(model.fields);
    open.add(next);
    for (const c of next.columns ?? []) if (!f.columns?.includes(c)) open.add(c); // a new table's first column
    if (keyTouched.has(f)) keyTouched.add(next);
    changed({ rebuild: true });
  }

  // ---------------------------------------------------------------------------

  function setMode(next) {
    if (next === mode) return;
    if (next === 'json') {
      let v;
      try { v = modelToSchema(model); } catch (err) { probs.replaceChildren(el('div', { class: 'bad' }, `Fix this before switching to JSON: ${err.message}`)); return; }
      schemaText.value = JSON.stringify(v.schema, null, 2);
      uiText.value = JSON.stringify(v.ui, null, 2);
    } else {
      try { readJson(); } catch (err) { jsonError.textContent = err.message; return; }
    }
    mode = next;
    btnFields.setAttribute('aria-pressed', String(mode === 'fields'));
    btnJson.setAttribute('aria-pressed', String(mode === 'json'));
    builderView.hidden = mode !== 'fields';
    jsonView.hidden = mode !== 'json';
    jsonError.textContent = '';
    if (mode === 'fields') changed({ rebuild: true });
  }

  /** Parses the JSON view into the model. */
  function readJson() {
    let s; let u = {};
    try { s = JSON.parse(schemaText.value || '{"type":"object"}'); } catch (err) { throw new Error(`JSON Schema: not valid JSON (${err.message})`); }
    if (!s || typeof s !== 'object' || Array.isArray(s) || s.type !== 'object') throw new Error('JSON Schema: must be an object with "type": "object"');
    if (withUi) {
      try { u = JSON.parse(uiText.value || '{}'); } catch (err) { throw new Error(`Display hints: not valid JSON (${err.message})`); }
      if (!u || typeof u !== 'object' || Array.isArray(u)) throw new Error('Display hints: must be a JSON object');
    }
    model = schemaToModel(s, u, { labels });
    markSaved();
    return { schema: s, ui: u };
  }

  function getValue() {
    if (mode === 'json') return readJson();
    return modelToSchema(model);
  }

  function setValue(s = { type: 'object' }, u = {}) {
    model = schemaToModel(s, u, { labels });
    markSaved();
    if (mode === 'json') {
      schemaText.value = JSON.stringify(s, null, 2);
      uiText.value = JSON.stringify(u, null, 2);
    } else changed({ rebuild: true });
  }

  renderList();
  renderPreview();
  return { root, getValue, setValue, isJsonMode: () => mode === 'json' };
}
