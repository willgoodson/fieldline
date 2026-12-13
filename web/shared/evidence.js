// Evidence rendering shared by the job page, review inbox and field app.
// Contract:
//   renderSubmission(template, submission) → Element  (a submitted form, read-only)
//   photoGrid(attachments, { local, onOpen }) → Element  (thumbnails; `local` are queued photos with blob URLs)
//   openViewer(list, index)  (full-screen viewer)
//
// Details:
// - `template` is a form template version as the API returns it ({ name, version, schema, ui }); it may be null,
//   in which case the submission's own keys are shown.
// - `attachments` are API attachments. `local` items are { url, filename?, contentType?, caption? } (url is a
//   blob: URL). The grid shows local items first, marked "Waiting to upload". `onOpen(index, list)` gets the index
//   into that combined list [...local, ...attachments]; without onOpen, a click opens openViewer on it.
// - `openViewer(list, index)` takes the same kind of items. Images show full size; other files show a file chip
//   with an "Open file" link. Previous/next buttons and arrow keys move; Escape closes; focus returns to where
//   it was.
// - Thumbnails and the viewer fetch short-lived download links from GET /attachments/{id} (`downloadUrl`).
import { api, el, fmtDateTime, humanize } from './app.js';
import { fieldsFromSchema } from './fields.js';

const CSS = `
.ev-submission { display: grid; gap: 6px; }
.ev-submission .ev-head { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
.ev-submission .ev-head strong { color: var(--ink); }
.ev-submission .ev-meta { color: var(--muted); font-size: 12px; }
.ev-fields { display: grid; grid-template-columns: minmax(110px, max-content) 1fr; gap: 4px 12px; margin: 0; }
.ev-fields dt { color: var(--muted); }
.ev-fields dd { margin: 0; color: var(--ink); overflow-wrap: anywhere; }
.ev-fields dd.ev-empty { color: var(--muted-2); }
.ev-table-wrap { overflow-x: auto; }
.ev-table { border-collapse: collapse; font-size: 12px; min-width: 100%; }
.ev-table th, .ev-table td { border: 1px solid var(--line); padding: 3px 6px; text-align: left; vertical-align: top; }
.ev-table th { background: var(--subtle); color: var(--ink-2); font-weight: 600; }
.ev-json { margin: 0; white-space: pre-wrap; font-size: 12px; color: var(--ink-2); }
.ev-grid { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 8px; }
.ev-grid li { margin: 0; }
.ev-tile { all: unset; box-sizing: border-box; cursor: pointer; display: grid; grid-template-rows: 96px auto; gap: 4px; width: 100%;
  border: 1px solid var(--line); border-radius: 8px; background: var(--panel-raised); padding: 4px; color: var(--ink); }
.ev-tile:hover { border-color: var(--accent); }
.ev-tile:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.ev-thumb { width: 100%; height: 96px; object-fit: cover; border-radius: 5px; background: var(--subtle); display: block; }
.ev-file { height: 96px; border-radius: 5px; background: var(--subtle); display: grid; place-items: center; color: var(--ink-2);
  font-size: 12px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; }
.ev-cap { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-badge { font-size: 10px; color: var(--warn-ink); background: var(--warn-bg); border: 1px solid var(--warn-line); border-radius: 999px; padding: 0 5px; justify-self: start; }
.ev-chip { display: inline-flex; gap: 6px; align-items: center; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: var(--ink); }
.ev-viewer { position: fixed; inset: 0; z-index: 3000; display: grid; grid-template-rows: auto 1fr auto; background: var(--bg); color: var(--ink); }
.ev-viewer header, .ev-viewer footer { display: flex; align-items: center; gap: 10px; padding: 10px 14px; background: var(--panel); border-color: var(--line); border-style: solid; border-width: 0; }
.ev-viewer header { border-bottom-width: 1px; }
.ev-viewer footer { border-top-width: 1px; justify-content: center; }
.ev-viewer .ev-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.ev-viewer .ev-stage { display: grid; place-items: center; min-height: 0; padding: 12px; overflow: auto; }
.ev-viewer .ev-stage img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 4px; background: var(--subtle); }
.ev-viewer header a { padding: 5px 10px; border: 1px solid var(--line); border-radius: 6px; text-decoration: none; color: var(--ink); background: var(--panel-raised); }
.ev-viewer header a:hover { background: var(--subtle); }
.ev-viewer .ev-info { color: var(--muted); font-size: 12px; text-align: center; }
@media print { .ev-viewer { display: none !important; } }
`;

function injectCss() {
  if (document.getElementById('evidence-css')) return;
  document.head.append(el('style', { id: 'evidence-css' }, CSS));
}

const isImage = (a) => /^image\//.test(a?.contentType ?? '') || (!a?.contentType && /\.(jpe?g|png|gif|webp|heic)$/i.test(a?.filename ?? ''));
const extOf = (name) => (/\.([a-z0-9]{1,5})$/i.exec(name ?? '')?.[1] ?? 'file');
const cap = (t) => String(t).replace(/^./, (c) => c.toUpperCase());

// Download links are short-lived, so they are cached for a few minutes only.
const urlCache = new Map();
const URL_TTL = 4 * 60_000;
/** A URL to show or download the item: a local blob URL, or a fresh download link for a stored attachment. */
async function urlFor(item) {
  if (item.url) return item.url;
  if (item.downloadUrl && !urlCache.has(item.id)) return item.downloadUrl;
  const hit = urlCache.get(item.id);
  if (hit && hit.at > Date.now() - URL_TTL) return hit.url;
  const { data } = await api('GET', `/attachments/${item.id}`);
  if (!data.downloadUrl) throw new Error('This file is not available.');
  urlCache.set(item.id, { url: data.downloadUrl, at: Date.now() });
  return data.downloadUrl;
}

// ---------------------------------------------------------------------------
// Form submissions
// ---------------------------------------------------------------------------

function showValue(spec, v) {
  if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return null;
  switch (spec?.type) {
    case 'boolean': return v ? 'Yes' : 'No';
    case 'enum': return spec.optionLabels?.[v] ?? cap(humanize(String(v)));
    case 'datetime': return fmtDateTime(v);
    case 'date': return new Date(`${v}T00:00:00`).toLocaleDateString([], { dateStyle: 'medium' });
    case 'list': return Array.isArray(v) ? v.join(', ') : String(v);
    case 'rows': return rowsTable(v, spec.columns);
    default: break;
  }
  if (Array.isArray(v) && v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) return rowsTable(v);
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ');
  if (typeof v === 'object') return el('pre', { class: 'ev-json' }, JSON.stringify(v, null, 2));
  return String(v);
}

/** An array of objects as a table; columns from the schema when known, else from the rows' keys. */
function rowsTable(rows, columns) {
  if (!Array.isArray(rows)) return String(rows);
  const cols = columns?.length
    ? columns
    : [...new Set(rows.flatMap((r) => Object.keys(r ?? {})))].map((k) => ({ name: k, label: cap(humanize(k)) }));
  return el('div', { class: 'ev-table-wrap' }, el('table', { class: 'ev-table' },
    el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, '#'), cols.map((c) => el('th', { scope: 'col' }, c.label)))),
    el('tbody', {}, rows.map((r, i) => el('tr', {}, el('td', {}, String(i + 1)), cols.map((c) => {
      const shown = showValue(c.type ? c : null, r?.[c.name]);
      return el('td', {}, shown ?? '');
    }))))));
}

export function renderSubmission(template, submission) {
  injectCss();
  const data = submission?.data ?? {};
  const specs = template?.schema ? fieldsFromSchema(template.schema, template.ui ?? {}) : [];
  const known = new Set(specs.map((s) => s.name));
  const extra = Object.keys(data).filter((k) => !known.has(k)).map((k) => ({ name: k, label: cap(humanize(k)), type: null }));
  const rows = [...specs, ...extra].flatMap((spec) => {
    const shown = showValue(spec, data[spec.name]);
    return [el('dt', {}, spec.label), el('dd', { class: shown === null ? 'ev-empty' : '' }, shown ?? 'Not filled in')];
  });
  const name = template?.name ?? cap(humanize(submission?.templateKey ?? 'form'));
  return el('div', { class: 'ev-submission' },
    el('div', { class: 'ev-head' },
      el('strong', {}, name),
      el('span', { class: 'ev-meta' }, [
        submission?.templateVersion ? `version ${submission.templateVersion}` : null,
        submission?.submittedAt ? `submitted ${fmtDateTime(submission.submittedAt)}` : null,
        submission?.stage ? `at ${humanize(submission.stage)}` : null,
      ].filter(Boolean).join(' · '))),
    rows.length ? el('dl', { class: 'ev-fields' }, rows) : el('p', { class: 'muted' }, 'No answers recorded.'));
}

// ---------------------------------------------------------------------------
// Photo grid
// ---------------------------------------------------------------------------

function tile(item, onClick, { pending = false } = {}) {
  const label = item.caption || item.filename || 'Photo';
  let media;
  if (isImage(item)) {
    media = el('img', { class: 'ev-thumb', alt: label, loading: 'lazy' });
    if (item.url) media.src = item.url;
    else {
      // Fetch the link only when the tile scrolls into view.
      const load = () => urlFor(item).then((u) => { media.src = u; }).catch(() => media.replaceWith(el('span', { class: 'ev-file' }, extOf(item.filename))));
      if ('IntersectionObserver' in window) {
        const io = new IntersectionObserver((entries) => {
          if (entries.some((e) => e.isIntersecting)) { io.disconnect(); load(); }
        });
        queueMicrotask(() => io.observe(media));
      } else load();
    }
  } else {
    media = el('span', { class: 'ev-file', 'aria-hidden': 'true' }, extOf(item.filename));
  }
  return el('li', {}, el('button', { type: 'button', class: 'ev-tile', onclick: onClick, title: label, 'aria-label': `Open ${label}` },
    media,
    el('span', { class: 'ev-cap' }, label),
    pending ? el('span', { class: 'ev-badge' }, 'Waiting to upload') : null));
}

export function photoGrid(attachments, { local = [], onOpen } = {}) {
  injectCss();
  const list = [...(local ?? []), ...(attachments ?? [])];
  const open = (i) => (onOpen ? onOpen(i, list) : openViewer(list, i));
  const nLocal = (local ?? []).length;
  return el('ul', { class: 'ev-grid photo-grid' }, list.map((item, i) => tile(item, () => open(i), { pending: i < nLocal })));
}

// ---------------------------------------------------------------------------
// Full-screen viewer
// ---------------------------------------------------------------------------

export function openViewer(list, index = 0) {
  injectCss();
  if (!list?.length) return;
  document.querySelector('.ev-viewer')?.remove();
  const returnFocus = document.activeElement;
  let i = Math.min(Math.max(index, 0), list.length - 1);
  let token = 0;

  const title = el('span', { class: 'ev-title', id: 'ev-viewer-title' });
  const stage = el('div', { class: 'ev-stage' });
  const info = el('div', { class: 'ev-info' });
  const counter = el('span', { class: 'muted' });
  const prev = el('button', { type: 'button', onclick: () => go(-1) }, '‹ Previous');
  const next = el('button', { type: 'button', onclick: () => go(1) }, 'Next ›');
  const closeBtn = el('button', { type: 'button', onclick: () => close() }, 'Close viewer');
  const openLink = el('a', { target: '_blank', rel: 'noopener' }, 'Open file');
  const root = el('div', { class: 'ev-viewer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ev-viewer-title', tabindex: '-1' },
    el('header', {}, title, openLink, closeBtn),
    el('div', {}, stage),
    el('footer', {}, prev, counter, next));
  root.children[1].style.cssText = 'display:grid;grid-template-rows:1fr auto;min-height:0';
  root.children[1].append(info);

  async function show() {
    const item = list[i];
    const mine = ++token;
    const label = item.caption || item.filename || 'File';
    title.textContent = label;
    counter.textContent = `${i + 1} of ${list.length}`;
    prev.disabled = list.length < 2;
    next.disabled = list.length < 2;
    info.textContent = [item.kind ? cap(humanize(item.kind)) : null, item.capturedAt ? `taken ${fmtDateTime(item.capturedAt)}` : item.createdAt ? `added ${fmtDateTime(item.createdAt)}` : null,
      item.tags?.length ? item.tags.map(humanize).join(', ') : null].filter(Boolean).join(' · ');
    stage.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
    openLink.hidden = true;
    try {
      const url = await urlFor(item);
      if (mine !== token) return;
      openLink.href = url;
      openLink.hidden = false;
      stage.replaceChildren(isImage(item)
        ? el('img', { src: url, alt: label })
        : el('a', { class: 'ev-chip', href: url, target: '_blank', rel: 'noopener' }, el('strong', {}, extOf(item.filename).toUpperCase()), label));
    } catch (err) {
      if (mine === token) stage.replaceChildren(el('p', { class: 'error' }, err.message || 'Could not load this file.'));
    }
  }
  function go(d) { i = (i + d + list.length) % list.length; show(); }
  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'Tab') {
      // Keep focus inside the viewer.
      const f = [...root.querySelectorAll('button:not(:disabled), a[href]:not([hidden])')];
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1).focus(); }
      else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus(); }
    }
  }
  function close() {
    document.removeEventListener('keydown', onKey, true);
    root.remove();
    document.body.style.overflow = '';
    if (returnFocus && typeof returnFocus.focus === 'function' && document.contains(returnFocus)) returnFocus.focus();
  }
  document.addEventListener('keydown', onKey, true);
  document.body.append(root);
  document.body.style.overflow = 'hidden';
  closeBtn.focus();
  show();
  return { close };
}
