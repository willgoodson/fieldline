// Photos on a job: thumbnails of stored photos (short-lived download links) and of photos still waiting on this
// phone (blob URLs), a full-screen viewer with tags, and deleting my own mistaken photo. Photos are downscaled on
// the phone before upload so they go up quickly on a weak signal.
import { $, api, describeError, el, fmtDateTime, humanize, toast } from '/shared/app.js';
import * as offline from './offline.js';

const MAX_SIDE = 2560;
const QUALITY = 0.85;
const SMALL_BYTES = 1_500_000;

/**
 * A copy of an image no longer than 2560 px on its longest side, as JPEG (quality 0.85). The original comes back
 * unchanged when it isn't an image the browser can draw, is already small, or the copy wouldn't be smaller.
 */
export async function downscaleImage(file) {
  if (!file?.type?.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
  let bitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { return file; } // HEIC on most browsers
  try {
    const { width, height } = bitmap;
    const longest = Math.max(width, height);
    if (longest <= MAX_SIDE && file.size <= SMALL_BYTES) return file;
    const scale = Math.min(1, MAX_SIDE / longest);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    const blob = canvas.convertToBlob
      ? await canvas.convertToBlob({ type: 'image/jpeg', quality: QUALITY })
      : await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
    if (!blob || blob.size >= file.size) return file;
    const name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
    return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified || Date.now() });
  } finally {
    bitmap.close?.();
  }
}

// Download links last a few minutes; keep them for a little less so a thumbnail never points at an expired one.
const links = new Map();
const LINK_MS = 4 * 60_000;
async function downloadUrl(id) {
  const hit = links.get(id);
  if (hit && Date.now() - hit.at < LINK_MS) return hit.url;
  const { data } = await api('GET', `/attachments/${id}`);
  links.set(id, { url: data.downloadUrl, at: Date.now() });
  return data.downloadUrl;
}

const isImage = (a) => (a.contentType ?? a.type ?? '').startsWith('image/');
const blobUrls = new Set();
function blobUrl(blob) {
  const u = URL.createObjectURL(blob);
  blobUrls.add(u);
  return u;
}
/** Free the blob URLs of the last render. */
export function releaseBlobs() {
  for (const u of blobUrls) URL.revokeObjectURL(u);
  blobUrls.clear();
}

/**
 * Photo items for a job: stored first (oldest first, the order they were taken), then queued on this phone.
 * Each item: { id, name, tags, capturedAt, queued, mine, attachment?, src() }.
 */
export function photoItems(atts, queued, me) {
  const stored = atts.filter((a) => a.kind === 'photo' && isImage(a)).map((a) => ({
    id: a.id, name: a.filename, tags: a.tags ?? [], capturedAt: a.capturedAt ?? a.createdAt, stage: a.stage,
    queued: false, mine: a.uploadedBy === me.clientId, src: () => downloadUrl(a.id),
  }));
  const local = queued.filter((u) => u.kind === 'photo' && (u.type ?? '').startsWith('image/')).map((u) => {
    let url = null;
    return {
      id: u.id, name: u.name, tags: u.tag ? [u.tag] : [], capturedAt: u.capturedAt, queued: true, mine: true,
      src: async () => (url ??= blobUrl(u.blob)),
    };
  });
  return [...stored, ...local];
}

function thumb(item, onOpen) {
  const img = el('img', { alt: '', loading: 'lazy', decoding: 'async' });
  const btn = el('button', { type: 'button', class: 'thumb', 'aria-label': `Open photo ${item.name}${item.tags.length ? `, tagged ${item.tags.join(', ')}` : ''}`, onclick: onOpen },
    img,
    item.queued ? el('span', { class: 'thumb-badge' }, 'Waiting') : null,
    item.tags.length ? el('span', { class: 'thumb-tag' }, item.tags.join(', ')) : null);
  item.src().then((u) => { img.src = u; }).catch(() => { btn.classList.add('no-image'); img.replaceWith(el('span', { class: 'thumb-name' }, item.name)); });
  return el('li', {}, btn);
}

/** The photo grid. `onChanged()` runs after a delete. */
export function photoGrid(job, items, { onChanged }) {
  if (!items.length) return el('p', { class: 'muted' }, 'No photos yet.');
  return el('ul', { class: 'gallery' }, items.map((item, i) => thumb(item, () => openViewer(job, items, i, { onChanged }))));
}

/** Other files (as-builts, documents, non-image uploads): tap to open with a short-lived link. */
export function fileList(atts) {
  const files = atts.filter((a) => !(a.kind === 'photo' && isImage(a)));
  if (!files.length) return null;
  return el('ul', { class: 'file-list' }, files.map((a) => el('li', {},
    el('button', { type: 'button', class: 'file', onclick: () => openFile(a.id) },
      `${a.kind === 'photo' ? '📷' : '📄'} ${a.filename}`, a.tags.length ? el('span', { class: 'muted small' }, ` ${a.tags.join(', ')}`) : null))));
}

async function openFile(id) {
  try {
    window.open(await downloadUrl(id), '_blank', 'noopener');
  } catch (err) {
    toast(offline.isNetworkError(err) ? 'No signal. Files open once you have signal.' : describeError(err), 'err');
  }
}

// ---------------------------------------------------------------------------
// Full-screen viewer
// ---------------------------------------------------------------------------

let viewer = null;

function openViewer(job, items, index, { onChanged }) {
  const dialog = $('#photo-viewer');
  let i = index;
  const show = async () => {
    const item = items[i];
    const img = $('#viewer-img');
    img.removeAttribute('src');
    img.alt = item.name;
    $('#viewer-name').textContent = item.name;
    $('#viewer-meta').textContent = [
      item.capturedAt ? `Taken ${fmtDateTime(item.capturedAt)}` : null,
      item.stage ? `during ${humanize(item.stage)}` : null,
      item.queued ? 'Saved on this phone, waiting for signal' : null,
    ].filter(Boolean).join(' · ');
    $('#viewer-tags').replaceChildren(...(item.tags.length ? item.tags.map((t) => el('span', { class: 'chip' }, t)) : [el('span', { class: 'muted small' }, 'No tags')]));
    $('#viewer-count').textContent = `${i + 1} of ${items.length}`;
    $('#viewer-prev').disabled = i === 0;
    $('#viewer-next').disabled = i === items.length - 1;
    const del = $('#viewer-delete');
    del.hidden = !item.mine;
    del.textContent = item.queued ? 'Remove from phone' : 'Delete photo';
    try { img.src = await item.src(); } catch { $('#viewer-meta').textContent += ' · Opens once you have signal'; }
  };
  viewer = {
    prev: () => { if (i > 0) { i--; show(); } },
    next: () => { if (i < items.length - 1) { i++; show(); } },
    remove: async () => {
      const item = items[i];
      const ok = await confirmDelete(item);
      if (!ok) return;
      try {
        if (item.queued) await offline.discardUpload(item.id);
        else await api('DELETE', `/attachments/${item.id}`);
        toast(item.queued ? 'Photo removed from this phone' : 'Photo deleted');
        dialog.close();
        onChanged?.();
      } catch (err) {
        toast(offline.isNetworkError(err) ? 'No signal. Delete the photo once you have signal.' : describeError(err), 'err');
      }
    },
  };
  show();
  dialog.showModal();
}

function confirmDelete(item) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = item.queued ? 'Remove this photo from the phone?' : 'Delete this photo?';
  $('#confirm-message').textContent = item.queued
    ? 'It was never uploaded, so it is gone for good once removed.'
    : 'It no longer counts as evidence for this job. The office can still see that it was deleted.';
  $('#confirm-ok').textContent = item.queued ? 'Remove photo' : 'Delete photo';
  return new Promise((resolve) => {
    dialog.returnValue = 'cancel';
    dialog.onclose = () => { dialog.onclose = null; resolve(dialog.returnValue === 'ok'); };
    dialog.showModal();
  });
}

/** Wire the viewer's buttons once. */
export function initViewer() {
  const dialog = $('#photo-viewer');
  $('#viewer-prev').addEventListener('click', () => viewer?.prev());
  $('#viewer-next').addEventListener('click', () => viewer?.next());
  $('#viewer-delete').addEventListener('click', () => viewer?.remove());
  $('#viewer-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') viewer?.prev();
    if (e.key === 'ArrowRight') viewer?.next();
  });
  // Swipe left / right between photos.
  let x0 = null;
  dialog.addEventListener('touchstart', (e) => { x0 = e.touches[0]?.clientX ?? null; }, { passive: true });
  dialog.addEventListener('touchend', (e) => {
    const x1 = e.changedTouches[0]?.clientX;
    if (x0 === null || x1 === undefined || Math.abs(x1 - x0) < 50) return;
    if (x1 < x0) viewer?.next(); else viewer?.prev();
    x0 = null;
  });
  dialog.addEventListener('close', () => { $('#viewer-img').removeAttribute('src'); });
}
