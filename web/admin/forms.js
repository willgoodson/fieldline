// Forms tab: list form templates, publish a new version with the field builder, retire or re-enable a form.
import { $, api, describeError, el, fmtDateTime, toast } from '/shared/app.js';
import { createFieldBuilder } from './field-builder.js';
import { keyFromLabel } from './field-schema.js';

const state = { forms: [], jobTypes: [], editing: null, builder: null, loaded: false };

/** Called when the tab opens. `jobTypes` is the admin page's job type list. */
export async function showForms(jobTypes) {
  state.jobTypes = jobTypes;
  if (!state.loaded) wire();
  state.loaded = true;
  if (!state.editing) await loadForms();
}

/** True while a new version is being edited and not yet published. */
export const formsDirty = () => !!state.editing;

async function loadForms() {
  const retired = $('#forms-show-retired').checked;
  try {
    state.forms = (await api('GET', `/form-templates${retired ? '?includeRetired=true' : ''}`)).data.items;
  } catch (err) {
    toast(describeError(err), 'err');
    return;
  }
  renderList();
}

const jtName = (k) => state.jobTypes.find((t) => t.key === k)?.name ?? k;

function renderList() {
  const body = $('#forms-table');
  if (!state.forms.length) {
    body.replaceChildren(el('tr', {}, el('td', { colspan: 5, class: 'muted' }, 'No forms yet. Add one with + New form.')));
    return;
  }
  body.replaceChildren(...state.forms.map((f) => {
    const n = Object.keys(f.schema?.properties ?? {}).length;
    return el('tr', {},
      el('td', {}, el('strong', {}, f.name), el('div', { class: 'muted small' }, [f.key, f.description].filter(Boolean).join(' · ')),
        el('div', { class: 'muted small' }, `${n} field${n === 1 ? '' : 's'}`)),
      el('td', {}, `v${f.version}`, el('div', { class: 'muted small' }, fmtDateTime(f.createdAt))),
      el('td', { class: 'small' }, f.jobTypes.length ? f.jobTypes.map(jtName).join(', ') : 'Every job type'),
      el('td', {}, f.active ? el('span', { class: 'pill ok' }, 'In use') : el('span', { class: 'pill off' }, 'Retired')),
      el('td', { class: 'row-actions' },
        el('button', { type: 'button', class: 'small', onclick: () => openEditor(f) }, 'New version'),
        el('button', { type: 'button', class: `small${f.active ? ' danger' : ''}`, onclick: () => setActive(f, !f.active) }, f.active ? 'Retire' : 'Re-enable')));
  }));
}

async function setActive(f, active) {
  if (!active && !confirm(`Retire "${f.name}"? Crews can no longer submit it, and workflows that require it can't move on until it is re-enabled. Past submissions stay.`)) return;
  try {
    await api('PATCH', `/form-templates/${f.key}`, { active });
    toast(active ? `${f.name} re-enabled` : `${f.name} retired`);
    if (!active && !$('#forms-show-retired').checked) $('#forms-show-retired').checked = true;
    await loadForms();
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

/** Opens the editor for a new version of `f`, or a new form when `f` is null. */
function openEditor(f = null) {
  state.editing = f ?? {};
  const form = $('#form-editor');
  form.reset();
  $('#form-editor-error').textContent = '';
  $('#form-editor-title').textContent = f ? `New version of ${f.name}` : 'New form';
  $('#form-editor-sub').textContent = f
    ? `Publishing makes v${f.version + 1}. Submissions already made keep v${f.version}; phones pick up the new version on their next sync.${f.active ? '' : ' This form is retired: re-enable it from the list for crews to use it.'}`
    : 'Publishing makes version 1. Crews see it on their next sync.';
  $('#form-editor-publish').textContent = f ? `Publish v${f.version + 1}` : 'Publish form';
  form.name.value = f?.name ?? '';
  form.key.value = f?.key ?? '';
  form.key.readOnly = !!f;
  form.description.value = f?.description ?? '';
  let keyEdited = !!f;
  form.key.oninput = () => { keyEdited = true; };
  form.name.oninput = () => { if (!keyEdited) form.key.value = keyFromLabel(form.name.value); };
  $('#form-job-types').replaceChildren(...state.jobTypes.map((t) => el('label', {},
    el('input', { type: 'checkbox', value: t.key, checked: f?.jobTypes?.includes(t.key) }), t.name, !t.active ? el('span', { class: 'muted small' }, ' (switched off)') : null)));
  state.builder = createFieldBuilder({ labels: 'ui', schema: f?.schema ?? { type: 'object', additionalProperties: false, properties: {} }, ui: f?.ui ?? {} });
  $('#form-builder').replaceChildren(state.builder.root);
  $('#forms-list-view').hidden = true;
  form.hidden = false;
  form.name.focus();
}

function closeEditor() {
  state.editing = null;
  state.builder = null;
  $('#form-editor').hidden = true;
  $('#forms-list-view').hidden = false;
}

async function publish(e) {
  e.preventDefault();
  const form = $('#form-editor');
  const err = $('#form-editor-error');
  err.textContent = '';
  const name = form.name.value.trim();
  const key = form.key.value.trim();
  if (!name) { err.textContent = 'Give the form a name.'; return; }
  if (!/^[a-z][a-z0-9_]*$/.test(key)) { err.textContent = 'Key: start with a letter; use only a–z, 0–9 and _.'; return; }
  let value;
  try { value = state.builder.getValue(); } catch (x) { err.textContent = x.message; return; }
  if (!Object.keys(value.schema.properties ?? {}).length) { err.textContent = 'Add at least one field.'; return; }
  const isNew = !state.editing?.key;
  if (isNew && state.forms.some((f) => f.key === key)) { err.textContent = `Key: a form called "${key}" already exists. Use New version on it instead.`; return; }
  const body = {
    key, name, description: form.description.value.trim() || null,
    jobTypes: [...$('#form-job-types').querySelectorAll('input:checked')].map((i) => i.value),
    schema: value.schema, ui: value.ui,
  };
  const btn = $('#form-editor-publish');
  btn.disabled = true;
  try {
    const t = (await api('POST', '/form-templates', body)).data;
    toast(`${t.name} v${t.version} published`);
    closeEditor();
    await loadForms();
  } catch (x) {
    err.textContent = describeError(x);
  } finally {
    btn.disabled = false;
  }
}

function wire() {
  $('#new-form').addEventListener('click', () => openEditor());
  $('#forms-show-retired').addEventListener('change', loadForms);
  $('#form-editor').addEventListener('submit', publish);
  $('#form-editor-cancel').addEventListener('click', () => {
    if (confirm('Discard this version? Nothing has been published.')) closeEditor();
  });
}
