// Field forms: drafts that survive closing the dialog or the app, and submitted forms shown read-only.
//
// The form dialog itself is the shared one (shared/fields.js askFields on #form-dialog). Drafts hook in from here:
// every input is saved to localStorage under the job and template, a dirty close (Escape or Cancel) asks whether to
// keep the draft, and the caller clears it once the form is submitted or queued.
import { $, el, fmtDateTime, humanize } from '/shared/app.js';
import { askFields, fieldsFromSchema, readFields } from '/shared/fields.js';

const PREFIX = 'jms.field.draft:';
const MAX_AGE_DAYS = 30;

export const draftKey = (jobId, templateKey) => `${jobId}:${templateKey}`;

export function loadDraft(key) {
  try {
    const d = JSON.parse(localStorage.getItem(PREFIX + key));
    return d && typeof d.values === 'object' ? d : null;
  } catch { return null; }
}
export function saveDraft(key, values) {
  try { localStorage.setItem(PREFIX + key, JSON.stringify({ at: Date.now(), values })); } catch { /* storage full: the dialog still works */ }
}
export function clearDraft(key) { localStorage.removeItem(PREFIX + key); }
/** Drafts for one job, as { templateKey, at }. */
export function draftsFor(jobId) {
  const out = [];
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith(`${PREFIX}${jobId}:`)) continue;
    const d = loadDraft(k.slice(PREFIX.length));
    if (d) out.push({ templateKey: k.slice(PREFIX.length + jobId.length + 1), at: d.at });
  }
  return out;
}
/** Drops drafts nobody came back to. */
export function pruneDrafts(days = MAX_AGE_DAYS) {
  const cutoff = Date.now() - days * 86_400_000;
  for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX) && (loadDraft(k.slice(PREFIX.length))?.at ?? 0) < cutoff) localStorage.removeItem(k);
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  for (const [k, v] of Object.entries(b)) a[k] = isObj(v) && isObj(a[k]) ? merge(a[k], v) : v;
  return a;
}
/** What is in the form right now, field by field, skipping any field that can't be read yet (half-typed JSON, empty rows). */
function readLoose(form, fields) {
  const out = {};
  for (const f of fields) {
    try { merge(out, readFields(form, [{ ...f, required: false }])); } catch { /* keep the rest */ }
  }
  return out;
}

/** "Keep draft / Discard draft / Keep editing" over the form dialog. Resolves 'keep', 'discard' or 'edit'. */
function askKeepOrDiscard() {
  const dialog = $('#draft-dialog');
  return new Promise((resolve) => {
    dialog.returnValue = 'edit';
    dialog.onclose = () => { dialog.onclose = null; resolve(dialog.returnValue || 'edit'); };
    dialog.showModal();
  });
}

/**
 * askFields with a draft. `key` names the draft (job + template). Returns { values, restored }: values is null when
 * the tech closed the form. The draft stays until the caller calls clearDraft (after submitting or queuing).
 */
export async function askWithDraft(title, fields, { key, initial = {}, intro, okLabel } = {}) {
  const saved = loadDraft(key);
  const dialog = $('#form-dialog');
  const form = $('#dynamic-form');
  const note = saved ? `Draft restored from ${fmtDateTime(new Date(saved.at).toISOString())}. It is kept on this phone until you submit.` : null;
  const pending = askFields(title, fields, { initial: saved ? saved.values : initial, intro: [note, intro].filter(Boolean).join(' ') || undefined, okLabel });

  // askFields has built the fields and opened the dialog synchronously.
  const ac = new AbortController();
  const { signal } = ac;
  const base = JSON.stringify(readLoose(form, fields));
  let dirty = false;
  const save = () => {
    const values = readLoose(form, fields);
    const now = JSON.stringify(values);
    dirty = now !== base;
    if (dirty || saved) saveDraft(key, values);
    else clearDraft(key);
  };
  form.addEventListener('input', save, { signal });
  form.addEventListener('change', save, { signal });
  // Adding or removing a row is a click, not an input.
  form.addEventListener('click', (e) => { if (e.target.closest('.rows-field button')) setTimeout(save); }, { signal });

  const guard = async (e) => {
    if (!dirty) return;
    e.preventDefault();
    const choice = await askKeepOrDiscard();
    if (choice === 'edit') return;
    if (choice === 'discard') clearDraft(key);
    dirty = false;
    dialog.close();
  };
  dialog.addEventListener('cancel', guard, { signal }); // Escape
  form.querySelector('button[value="cancel"]')?.addEventListener('click', guard, { signal });

  const values = await pending;
  ac.abort();
  return { values, restored: !!saved };
}

// ---------------------------------------------------------------------------
// Submitted forms, read-only
// ---------------------------------------------------------------------------

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

function showValue(f, v) {
  if (v === undefined || v === null || v === '') return el('span', { class: 'muted' }, 'Not filled in');
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (f?.type === 'enum') return f.optionLabels?.[v] ?? humanize(String(v)).replace(/^./, (c) => c.toUpperCase());
  if (f?.type === 'datetime') return fmtDateTime(v);
  if (f?.type === 'rows' && Array.isArray(v)) {
    return el('div', { class: 'table-wrap' }, el('table', { class: 'mini' },
      el('thead', {}, el('tr', {}, f.columns.map((c) => el('th', {}, c.label)))),
      el('tbody', {}, v.map((row) => el('tr', {}, f.columns.map((c) => el('td', {}, showValue(c, row[c.name]))))))));
  }
  if (Array.isArray(v)) return v.every((x) => typeof x !== 'object') ? v.join(', ') : el('pre', { class: 'json' }, JSON.stringify(v, null, 2));
  if (typeof v === 'object') return el('pre', { class: 'json' }, JSON.stringify(v, null, 2));
  return String(v);
}

/** A submission as labelled fields, in the template's order. Keys the template no longer has are listed after. */
export function submissionFields(template, submission) {
  const specs = template ? fieldsFromSchema(template.schema, template.ui) : [];
  const data = submission.data ?? {};
  const known = new Set(specs.map((f) => f.name.split('.')[0]));
  const rows = [
    ...specs.map((f) => [f.label, showValue(f, getPath(data, f.name))]),
    ...Object.keys(data).filter((k) => !known.has(k)).map((k) => [humanize(k), showValue(null, data[k])]),
  ];
  return el('dl', { class: 'kv form-view' }, rows.flatMap(([label, value]) => [el('dt', {}, label), el('dd', {}, value)]));
}

/** Opens a submitted form read-only. Resolves 'correct' when the tech taps "Submit a correction". */
export function viewSubmission(template, submission, { canCorrect = true } = {}) {
  const dialog = $('#view-dialog');
  $('#view-title').textContent = template?.name ?? humanize(submission.templateKey);
  $('#view-meta').textContent = `Version ${submission.templateVersion} · submitted ${fmtDateTime(submission.submittedAt)}${submission.stage ? ` · during ${humanize(submission.stage)}` : ''}`;
  $('#view-body').replaceChildren(submissionFields(template, submission));
  $('#view-correct').hidden = !canCorrect || !template;
  return new Promise((resolve) => {
    dialog.returnValue = 'close';
    dialog.onclose = () => { dialog.onclose = null; resolve(dialog.returnValue); };
    dialog.showModal();
  });
}
