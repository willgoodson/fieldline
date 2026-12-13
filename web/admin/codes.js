// T&M codes tab: search, add, edit and switch usage codes on or off; import a catalog from pasted CSV.
import { $, api, describeError, el, fmtDateTime, toast } from '/shared/app.js';

const KIND = { labor: 'Labor', equipment: 'Equipment', material: 'Material', unit: 'Unit work' };
const state = { codes: [], loaded: false, plan: null };

export async function showCodes() {
  if (!state.loaded) wire();
  state.loaded = true;
  await loadCodes();
}

async function loadCodes() {
  try {
    state.codes = (await api('GET', '/usage-codes')).data.items;
  } catch (err) {
    toast(describeError(err), 'err');
    return;
  }
  render();
}

function render() {
  const q = $('#codes-search').value.trim().toLowerCase();
  const kind = $('#codes-kind').value;
  const status = $('#codes-status').value;
  const shown = state.codes.filter((c) => (!q || c.code.toLowerCase().includes(q) || c.name.toLowerCase().includes(q))
    && (!kind || c.kind === kind) && (status === '' || String(c.active) === status));
  $('#codes-count').textContent = `${shown.length} of ${state.codes.length} codes`;
  $('#codes-table').replaceChildren(...(shown.length ? shown.map((c) => el('tr', {},
    el('td', { class: 'code' }, c.code),
    el('td', {}, c.name, c.externalRef ? el('div', { class: 'muted small' }, `ERP ${Object.values(c.externalRef).join(' · ')}`) : null),
    el('td', {}, KIND[c.kind] ?? c.kind),
    el('td', {}, c.unit),
    el('td', {}, c.active ? el('span', { class: 'pill ok' }, 'Active') : el('span', { class: 'pill off' }, 'Inactive'),
      el('div', { class: 'muted small' }, `changed ${fmtDateTime(c.updatedAt)}`)),
    el('td', { class: 'row-actions' },
      el('button', { type: 'button', class: 'small', onclick: () => editCode(c) }, 'Edit'),
      el('button', { type: 'button', class: `small${c.active ? ' danger' : ''}`, onclick: () => setActive(c, !c.active) }, c.active ? 'Deactivate' : 'Activate')),
  )) : [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, state.codes.length ? 'No code matches.' : 'No codes yet. Add one or import the ERP catalog.'))]));
}

/** PUT replaces every field, so the code's other values (and its ERP reference) are sent back unchanged. */
const putCode = (c, patch) => api('PUT', `/usage-codes/${encodeURIComponent(c.code)}`, {
  kind: c.kind, name: c.name, unit: c.unit, active: c.active, ...(c.externalRef ? { externalRef: c.externalRef } : {}), ...patch,
});

async function setActive(c, active) {
  if (!active && !confirm(`Deactivate ${c.code} (${c.name})? Crews can no longer record new entries against it. Existing entries stay.`)) return;
  try {
    await putCode(c, { active });
    toast(`${c.code} ${active ? 'activated' : 'deactivated'}`);
    await loadCodes();
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

function editCode(c = null) {
  const dialog = $('#code-dialog');
  const form = $('#code-form');
  form.reset();
  $('#code-error').textContent = '';
  $('#code-title').textContent = c ? `Edit ${c.code}` : 'Add code';
  $('#code-save').textContent = c ? 'Save changes' : 'Add code';
  $('#code-hint').textContent = c
    ? 'The code itself can\'t change. Kind and unit can only change while no entry uses the code.'
    : 'Capital letters, digits, dot, dash and underscore. It can\'t change later.';
  form.code.value = c?.code ?? '';
  form.code.readOnly = !!c;
  form.name.value = c?.name ?? '';
  form.kind.value = c?.kind ?? 'labor';
  form.unit.value = c?.unit ?? '';
  form.code.oninput = () => { const p = form.code.selectionStart; form.code.value = form.code.value.toUpperCase(); form.code.setSelectionRange(p, p); };
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const code = form.code.value.trim();
    if (!c && state.codes.some((x) => x.code === code)) { $('#code-error').textContent = `${code} already exists. Edit it instead.`; return; }
    const values = { kind: form.kind.value, name: form.name.value.trim(), unit: form.unit.value.trim() };
    try {
      if (c) await putCode(c, values);
      else await api('PUT', `/usage-codes/${encodeURIComponent(code)}`, { ...values, active: true });
      dialog.close();
      toast(c ? `${code} saved` : `${code} added`);
      await loadCodes();
    } catch (err) {
      // 409 code_in_use: the API refuses a kind or unit change once entries use the code.
      $('#code-error').textContent = err.body?.code === 'code_in_use' || err.status === 409
        ? `${code} already has time & material entries, so its kind and unit can't change. Add a new code instead and deactivate this one.`
        : describeError(err);
    }
  };
  dialog.showModal();
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/** Rows of cells from CSV text: commas or tabs (a spreadsheet paste), "quoted, cells" and "" escapes. */
export function parseCsv(text) {
  const rows = [];
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    const sep = line.includes('\t') && !line.includes(',') ? '\t' : ',';
    const cells = [];
    let cur = '';
    let quoted = false;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (quoted) {
        if (ch === '"' && line[j + 1] === '"') { cur += '"'; j += 1; } else if (ch === '"') quoted = false; else cur += ch;
      } else if (ch === '"' && !cur.trim()) { quoted = true; cur = ''; } else if (ch === sep) { cells.push(cur.trim()); cur = ''; } else cur += ch;
    }
    cells.push(cur.trim());
    rows.push({ line: i + 1, cells });
  });
  return rows;
}

const KINDS = { labor: 'labor', labour: 'labor', equipment: 'equipment', material: 'material', materials: 'material', unit: 'unit', 'unit work': 'unit' };
const YES = ['', 'yes', 'y', 'true', '1', 'active'];
const NO = ['no', 'n', 'false', '0', 'inactive'];

/** What importing each row would do against the current codes: new, change, same, or error (with a note). */
export function importPlan(rows, codes) {
  const byCode = new Map(codes.map((c) => [c.code, c]));
  const seen = new Set();
  const body = rows.length && /^code$/i.test(rows[0].cells[0] ?? '') ? rows.slice(1) : rows; // optional header row
  return body.map(({ line, cells }) => {
    const [rawCode = '', rawKind = '', name = '', unit = '', rawActive = ''] = cells;
    const code = rawCode.toUpperCase();
    const kind = KINDS[rawKind.toLowerCase()];
    const act = rawActive.toLowerCase();
    const problem = !/^[A-Z0-9][A-Z0-9_.-]{0,63}$/.test(code) ? 'code: capital letters, digits, dot, dash and underscore'
      : seen.has(code) ? 'this code is listed twice'
        : !kind ? 'kind must be labor, equipment, material or unit'
          : !name ? 'name is missing'
            : !unit || unit.length > 20 ? 'unit is missing or longer than 20 characters'
              : !YES.includes(act) && !NO.includes(act) ? 'active must be yes or no'
                : null;
    seen.add(code);
    if (problem) return { line, code, action: 'error', note: problem };
    const values = { kind, name, unit, active: !NO.includes(act) };
    const prev = byCode.get(code);
    if (!prev) return { line, code, values, action: 'new' };
    const changes = ['kind', 'name', 'unit', 'active'].filter((k) => prev[k] !== values[k]);
    if (!changes.length) return { line, code, values, action: 'same' };
    const note = changes.includes('kind') || changes.includes('unit')
      ? `changes ${changes.join(', ')}; kind and unit are refused if entries use the code` : `changes ${changes.join(', ')}`;
    return { line, code, values, action: 'change', note };
  });
}

function openImport() {
  const form = $('#import-form');
  form.reset();
  state.plan = null;
  $('#import-preview').replaceChildren();
  $('#import-error').textContent = '';
  $('#import-apply').disabled = true;
  $('#import-apply').textContent = 'Apply changes';
  form.csv.oninput = () => { state.plan = null; $('#import-apply').disabled = true; };
  form.onsubmit = async (e) => {
    const action = e.submitter?.value;
    if (action === 'cancel') return;
    e.preventDefault();
    if (action === 'preview') preview();
    if (action === 'apply') await apply();
  };
  $('#import-dialog').showModal();
  form.csv.focus();
}

const LABEL = { new: ['new', 'New'], change: ['warn', 'Change'], same: ['', 'No change'], error: ['off', 'Problem'] };

function preview() {
  $('#import-error').textContent = '';
  const rows = parseCsv($('#import-form').csv.value);
  if (!rows.length) { $('#import-error').textContent = 'Paste at least one row.'; return; }
  const plan = importPlan(rows, state.codes);
  state.plan = plan;
  const todo = plan.filter((p) => p.action === 'new' || p.action === 'change');
  const bad = plan.filter((p) => p.action === 'error').length;
  $('#import-preview').replaceChildren(
    el('p', { class: 'small' }, `${plan.filter((p) => p.action === 'new').length} new, ${plan.filter((p) => p.action === 'change').length} changed, ${plan.filter((p) => p.action === 'same').length} unchanged${bad ? `, ${bad} with problems (skipped)` : ''}.`),
    el('table', { class: 'grid' },
      el('thead', {}, el('tr', {}, ['Line', 'Code', 'Name', 'Kind', 'Unit', 'Active', ''].map((h) => el('th', {}, h)))),
      el('tbody', {}, plan.map((p) => el('tr', {},
        el('td', {}, p.line),
        el('td', { class: 'code' }, p.code || '—'),
        el('td', {}, p.values?.name ?? ''),
        el('td', {}, p.values ? KIND[p.values.kind] ?? p.values.kind : ''),
        el('td', {}, p.values?.unit ?? ''),
        el('td', {}, p.values ? (p.values.active ? 'yes' : 'no') : ''),
        el('td', { class: p.action === 'error' ? 'bad' : '' }, el('span', { class: `pill ${LABEL[p.action][0]}` }, LABEL[p.action][1]), p.note ? el('div', { class: 'small' }, p.note) : null))))));
  $('#import-apply').disabled = !todo.length;
  $('#import-apply').textContent = todo.length ? `Apply ${todo.length} change${todo.length === 1 ? '' : 's'}` : 'Nothing to apply';
}

async function apply() {
  const todo = (state.plan ?? []).filter((p) => p.action === 'new' || p.action === 'change');
  if (!todo.length) return;
  $('#import-apply').disabled = true;
  const failed = [];
  for (const p of todo) {
    const existing = state.codes.find((c) => c.code === p.code);
    try {
      await api('PUT', `/usage-codes/${encodeURIComponent(p.code)}`, { ...p.values, ...(existing?.externalRef ? { externalRef: existing.externalRef } : {}) });
    } catch (err) {
      failed.push(`${p.code}: ${err.status === 409 ? 'has entries, so its kind and unit can\'t change' : describeError(err)}`);
    }
  }
  await loadCodes();
  if (failed.length) {
    state.plan = null;
    $('#import-error').textContent = `${todo.length - failed.length} applied, ${failed.length} refused: ${failed.join('; ')}`;
    $('#import-apply').textContent = 'Apply changes';
  } else {
    $('#import-dialog').close();
    toast(`Imported ${todo.length} code${todo.length === 1 ? '' : 's'}`);
  }
}

function wire() {
  $('#codes-search').addEventListener('input', render);
  $('#codes-kind').addEventListener('change', render);
  $('#codes-status').addEventListener('change', render);
  $('#add-code').addEventListener('click', () => editCode());
  $('#import-codes').addEventListener('click', openImport);
}
