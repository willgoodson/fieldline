// Job notes thread, shared by the field app, the dispatch board and any job page.
//
//   mountComments(container, { jobId, me, fetchJson, send }) → { refresh(): Promise<void> }
//
// - `me` is the GET /me result.
// - `fetchJson(path)` returns parsed JSON (it may come from an offline cache).
// - `send(cmd)` is optional. When given, posting goes through it with
//   { type: 'addComment', jobId, clientCommentId, body, visibility } and it resolves to
//   { queued: boolean, result? }. A queued note shows "Waiting for signal" until the
//   server returns it. Without `send`, notes are posted directly to the API.
// Editing and deleting need signal, so they always go straight to the API.
import { api, el, fmtDateTime, humanize } from '/shared/app.js';

const FIELD_ROLES = new Set(['technician', 'contractor']);
const PENDING_KEY = 'jms.notes.pending';
const PENDING_MAX_AGE_MS = 7 * 24 * 3_600_000;
const MAX_BODY = 5000;

const CSS = `
.cm { display: grid; gap: 10px; }
.cm h3 { font-size: 13px; margin: 0; }
.cm-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.cm-note { border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel-raised); padding: 8px 10px; display: grid; gap: 4px; }
.cm-note.office { border-color: var(--warn-line); background: var(--warn-bg); }
.cm-note.pending { border-style: dashed; }
.cm-note.deleted { background: transparent; }
.cm-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; font-size: 12px; color: var(--muted); }
.cm-author { color: var(--ink); font-weight: 600; font-size: 13px; }
.cm-badge { display: inline-block; padding: 0 6px; border-radius: 999px; font-size: 11px; background: var(--subtle); color: var(--ink-2); }
.cm-badge.office { background: var(--warn-bg); color: var(--warn-ink); border: 1px solid var(--warn-line); }
.cm-badge.pending { background: var(--info-bg); color: var(--info-ink); }
.cm-body { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); }
.cm-deleted { margin: 0; font-style: italic; color: var(--muted); }
.cm-actions { display: flex; gap: 6px; justify-content: flex-end; }
.cm-empty { margin: 0; color: var(--muted); }
.cm-form { display: grid; gap: 6px; }
.cm-form textarea, .cm-edit textarea { width: 100%; min-height: 64px; resize: vertical; }
.cm-form-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.cm-form-row .cm-spacer { flex: 1; }
.cm-error { margin: 0; color: var(--danger-ink); font-size: 12px; }
.cm-error:empty { display: none; }
.cm-edit { display: grid; gap: 6px; }
@media (pointer: coarse) {
  .cm button { min-height: 44px; padding: 8px 14px; }
  .cm button.small { min-height: 40px; padding: 6px 12px; font-size: 14px; }
  .cm textarea { font-size: 16px; min-height: 88px; }
  .cm label.inline { min-height: 44px; font-size: 14px; }
  .cm label.inline input { width: 20px; height: 20px; }
}
`;

function injectCss() {
  if (document.getElementById('comments-css')) return;
  document.head.append(el('style', { id: 'comments-css' }, CSS));
}

const newClientId = () => (crypto.randomUUID ? crypto.randomUUID() : `note-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const roleLabel = (role) => { const s = humanize(role); return s.charAt(0).toUpperCase() + s.slice(1); };

// Queued notes survive a reload: they stay listed until the server returns them.
function loadPending(jobId) {
  try {
    const all = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}');
    return (all[jobId] ?? []).filter((n) => Date.now() - Date.parse(n.createdAt) < PENDING_MAX_AGE_MS);
  } catch { return []; }
}
function savePending(jobId, list) {
  try {
    const all = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}');
    if (list.length) all[jobId] = list; else delete all[jobId];
    localStorage.setItem(PENDING_KEY, JSON.stringify(all));
  } catch { /* storage full or blocked: pending notes then last until reload */ }
}

function problemText(err, fallback) {
  if (err?.status === undefined) return `${fallback} Check your signal and try again.`;
  return err.body?.detail || err.body?.title || err.message || fallback;
}

export function mountComments(container, { jobId, me, fetchJson, send } = {}) {
  injectCss();
  const isOffice = !FIELD_ROLES.has(me?.role);
  const canWrite = (me?.scopes ?? []).includes('jobs:write');
  let notes = [];
  let pending = loadPending(jobId);
  let loadError = '';
  let editing = null; // id of the note being edited
  let loadSeq = 0;

  const list = el('ul', { class: 'cm-list', 'aria-live': 'polite' });
  const status = el('p', { class: 'cm-error', role: 'alert' });
  const root = el('section', { class: 'cm section', 'aria-label': 'Notes' }, el('h3', {}, 'Notes'), list, status);

  // Composer
  const textarea = el('textarea', { id: `cm-text-${jobId}`, maxlength: String(MAX_BODY), rows: '3', placeholder: 'Write a note' });
  const officeBox = el('input', { type: 'checkbox' });
  const postBtn = el('button', { type: 'submit', class: 'primary' }, 'Post note');
  const formError = el('p', { class: 'cm-error', role: 'alert' });
  const form = el('form', { class: 'cm-form', onsubmit: (e) => { e.preventDefault(); post(); } },
    el('label', { for: textarea.id }, 'Add a note'),
    textarea,
    el('div', { class: 'cm-form-row' },
      isOffice ? el('label', { class: 'inline', title: 'Technicians and contractors will not see this note' }, officeBox, 'Office only') : null,
      el('span', { class: 'cm-spacer' }),
      postBtn),
    formError);
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); post(); }
  });
  if (canWrite) root.append(form);
  container.replaceChildren(root);

  function render() {
    const known = new Set(notes.map((n) => n.clientCommentId).filter(Boolean));
    const stillPending = pending.filter((p) => !known.has(p.clientCommentId));
    if (stillPending.length !== pending.length) { pending = stillPending; savePending(jobId, pending); }
    const items = [...notes.map(noteItem), ...pending.map(pendingItem)];
    if (!items.length) {
      list.replaceChildren(loadError ? '' : el('li', { class: 'cm-empty' }, 'No notes yet. Leave a note for the next crew or the office.'));
    } else {
      list.replaceChildren(...items);
    }
    status.textContent = loadError;
  }

  function meta(n, extra = []) {
    return el('div', { class: 'cm-meta' },
      el('span', { class: 'cm-author' }, n.author?.name ?? me?.name ?? ''),
      el('span', {}, roleLabel(n.author?.role ?? me?.role)),
      el('time', { datetime: n.createdAt }, fmtDateTime(n.createdAt)),
      n.visibility === 'office' ? el('span', { class: 'cm-badge office' }, 'Office only') : null,
      ...extra);
  }

  function noteItem(n) {
    if (n.deletedAt) {
      return el('li', { class: 'cm-note deleted', dataset: { id: n.id } }, meta(n), el('p', { class: 'cm-deleted' }, 'Note deleted'));
    }
    const mine = n.author?.clientId === me?.clientId;
    const canEdit = canWrite && mine && Date.now() < Date.parse(n.editableUntil);
    const canDelete = canWrite && (mine || me?.role === 'admin');
    const li = el('li', { class: `cm-note${n.visibility === 'office' ? ' office' : ''}`, dataset: { id: n.id } },
      meta(n, [n.editedAt ? el('span', { title: `Edited ${fmtDateTime(n.editedAt)}` }, '(edited)') : null]));
    if (editing === n.id) {
      li.append(editForm(n));
      return li;
    }
    li.append(el('p', { class: 'cm-body' }, n.body));
    if (canEdit || canDelete) {
      li.append(el('div', { class: 'cm-actions' },
        canEdit ? el('button', { type: 'button', class: 'small', onclick: () => { editing = n.id; render(); list.querySelector('.cm-edit textarea')?.focus(); } }, 'Edit') : null,
        canDelete ? el('button', { type: 'button', class: 'small', onclick: () => remove(n) }, 'Delete') : null));
    }
    return li;
  }

  function pendingItem(p) {
    return el('li', { class: `cm-note pending${p.visibility === 'office' ? ' office' : ''}` },
      meta(p, [el('span', { class: 'cm-badge pending' }, 'Waiting for signal')]),
      el('p', { class: 'cm-body' }, p.body));
  }

  function editForm(n) {
    const box = el('textarea', { maxlength: String(MAX_BODY), 'aria-label': 'Edit note' });
    box.value = n.body;
    const err = el('p', { class: 'cm-error', role: 'alert' });
    const save = el('button', { type: 'button', class: 'primary small' }, 'Save note');
    save.addEventListener('click', async () => {
      const body = box.value.trim();
      if (!body) { err.textContent = 'A note needs some text.'; return; }
      save.disabled = true;
      try {
        const { data } = await api('PATCH', `/comments/${encodeURIComponent(n.id)}`, { body });
        notes = notes.map((x) => (x.id === data.id ? data : x));
        editing = null;
        render();
      } catch (e) {
        err.textContent = e.body?.code === 'edit_window_closed'
          ? 'Notes can only be edited for 15 minutes after posting.'
          : problemText(e, 'Could not save the note.');
        save.disabled = false;
      }
    });
    return el('div', { class: 'cm-edit' }, box,
      el('div', { class: 'cm-actions' },
        el('button', { type: 'button', class: 'small', onclick: () => { editing = null; render(); } }, 'Cancel'),
        save),
      err);
  }

  async function remove(n) {
    if (!confirm('Delete this note? It will show as "Note deleted".')) return;
    try {
      const { data } = await api('DELETE', `/comments/${encodeURIComponent(n.id)}`);
      notes = notes.map((x) => (x.id === data.id ? data : x));
      render();
    } catch (e) {
      status.textContent = problemText(e, 'Could not delete the note.');
    }
  }

  async function post() {
    const body = textarea.value.trim();
    formError.textContent = '';
    if (!body) { formError.textContent = 'Write a note first.'; textarea.focus(); return; }
    if (postBtn.disabled) return;
    const visibility = isOffice && officeBox.checked ? 'office' : 'everyone';
    const clientCommentId = newClientId();
    postBtn.disabled = true;
    try {
      if (send) {
        const res = await send({ type: 'addComment', jobId, clientCommentId, body, visibility });
        if (res?.queued) {
          pending = [...pending, { clientCommentId, body, visibility, createdAt: new Date().toISOString(), author: { clientId: me?.clientId, name: me?.name, role: me?.role } }];
          savePending(jobId, pending);
        }
      } else {
        const { data } = await api('POST', `/jobs/${encodeURIComponent(jobId)}/comments`, { body, visibility, clientCommentId });
        if (!notes.some((x) => x.id === data.id)) notes = [...notes, data];
      }
      textarea.value = '';
      officeBox.checked = false;
      render();
      if (!send || !pendingHas(clientCommentId)) await refresh();
    } catch (e) {
      formError.textContent = problemText(e, 'Could not post the note.');
    } finally {
      postBtn.disabled = false;
    }
  }
  const pendingHas = (id) => pending.some((p) => p.clientCommentId === id);

  async function refresh() {
    const seq = ++loadSeq;
    try {
      const all = [];
      let after = null;
      for (let page = 0; page < 20; page++) {
        // The first page is the bare path, so an offline cache can answer it from the sync bundle.
        const res = await fetchJson(`/jobs/${encodeURIComponent(jobId)}/comments${after ? `?after=${encodeURIComponent(after)}` : ''}`);
        all.push(...(res?.items ?? []));
        after = res?.nextAfter;
        if (!after) break;
      }
      if (seq !== loadSeq) return;
      notes = all;
      loadError = '';
    } catch (e) {
      if (seq !== loadSeq) return;
      loadError = notes.length || pending.length ? '' : (e?.status === undefined ? 'Notes could not be loaded with no signal.' : problemText(e, 'Notes could not be loaded.'));
    }
    render();
  }

  render();
  refresh();
  return { refresh };
}
