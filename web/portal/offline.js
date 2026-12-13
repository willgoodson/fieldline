// Offline support for the field app.
//
// Reading: every GET the app makes is cached on the phone (localStorage), so the last known jobs, steps and forms
// still open with no signal. Writing: when the network is unreachable, booking status, steps, forms and new time &
// materials entries are queued as /sync/commands and replayed when the phone is back online. Photos and files are
// queued in IndexedDB and uploaded then. The server's rules win on replay. Anything it refuses is kept with the reason,
// so the tech can see it.
import { api } from '/shared/app.js';

const OUTBOX = 'jms.field.outbox';
const REJECTED = 'jms.field.rejected';
const CACHE = 'jms.field.cache:';
const DEVICE = 'jms.field.device';
const CACHE_DAYS = 7;

/** True when the request never reached the server (no signal, DNS, server down), as opposed to an API answer. */
export const isNetworkError = (err) => !(err && typeof err.status === 'number');

const read = (key, fallback = null) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } };

const listeners = new Set();
/** Subscribe to queue and connection changes. */
export const onChange = (fn) => listeners.add(fn);
const emit = () => { for (const fn of listeners) try { fn(status()); } catch { /* a listener's problem, not ours */ } };

let reachable = navigator.onLine;
let lastSync = read('jms.field.lastSync', 0);
let uploadCount = 0;
const markReachable = (ok) => { if (ok !== reachable) { reachable = ok; emit(); } };
window.addEventListener('online', () => { reachable = true; emit(); flush(); });
window.addEventListener('offline', () => { reachable = false; emit(); });

export function status() {
  return { online: reachable, pending: pending().length + uploadCount, rejected: rejected().length, lastSync };
}

// ---------------------------------------------------------------------------
// Read cache
// ---------------------------------------------------------------------------

/**
 * GET with an offline fallback. Returns `{ data, stale, at }`. `stale` is true when the answer came from the phone's
 * cache because the server could not be reached. API errors (403, 404…) are thrown as usual.
 */
export async function cachedGet(path, key = path) {
  try {
    const { data } = await api('GET', path);
    markReachable(true);
    if (!write(CACHE + key, { at: Date.now(), data })) pruneCache(0);
    return { data, stale: false, at: Date.now() };
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    markReachable(false);
    const hit = read(CACHE + key);
    if (!hit) throw Object.assign(new Error('No signal, and this has not been opened on this phone before.'), { offline: true });
    return { data: hit.data, stale: true, at: hit.at };
  }
}

/** The last cached value for a key, without touching the network. */
export const cachedValue = (key) => read(CACHE + key)?.data ?? null;
export const remember = (key, data) => write(CACHE + key, { at: Date.now(), data });

/** Drops cached entries older than `days`, so the phone's storage never fills up with old jobs. */
export function pruneCache(days = CACHE_DAYS) {
  const cutoff = Date.now() - days * 86_400_000;
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith(CACHE)) continue;
    if ((read(k)?.at ?? 0) < cutoff || days === 0 && k.startsWith(`${CACHE}job:`)) localStorage.removeItem(k);
  }
}

// ---------------------------------------------------------------------------
// Command queue
// ---------------------------------------------------------------------------

export const pending = () => read(OUTBOX, []);
export const rejected = () => read(REJECTED, []);
export const pendingFor = (jobId) => pending().filter((c) => c.jobId === jobId);

const deviceId = () => {
  let id = localStorage.getItem(DEVICE);
  if (!id) { id = `field-${crypto.randomUUID()}`; localStorage.setItem(DEVICE, id); }
  return id;
};

/**
 * Queue a sync command, for example `{ type: 'transition', jobId, payload: { transition }, label: 'Start work', jobNumber }`.
 * `label` and `jobNumber` are only for the screen; they are not sent to the server.
 */
export function enqueue(cmd) {
  const full = { id: crypto.randomUUID(), clientTime: new Date().toISOString(), ...cmd };
  write(OUTBOX, [...pending(), full]);
  emit();
  return full;
}

export function dismissRejected(id = null) {
  const gone = id ? rejected().filter((r) => r.id === id) : rejected();
  write(REJECTED, id ? rejected().filter((r) => r.id !== id) : []);
  // A refused photo stays on the phone until the tech dismisses it.
  for (const r of gone) if (r.type === 'upload') store('readwrite', (st) => st.delete(r.id)).then(() => queuedUploads()).then(emit).catch(() => {});
  emit();
}

/** Put a refused upload back in the queue (e.g. after the job was reopened). */
export async function retryUpload(id) {
  const u = await store('readonly', (st) => st.get(id));
  if (u) await store('readwrite', (st) => st.put({ ...u, refused: false }));
  write(REJECTED, rejected().filter((r) => r.id !== id));
  await queuedUploads();
  emit();
  return flush();
}

/** Where the phone is, best effort: a recent fix if there is one, never more than a few seconds' wait. Null without permission. */
export function currentPoint() {
  if (!navigator.geolocation) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => resolve(null), 4000);
    navigator.geolocation.getCurrentPosition(
      (pos) => done({ type: 'Point', coordinates: [Number(pos.coords.longitude.toFixed(6)), Number(pos.coords.latitude.toFixed(6))] }),
      () => done(null),
      { enableHighAccuracy: false, maximumAge: 120_000, timeout: 4000 },
    );
  });
}

let flushing = null;
/** Send everything queued. Safe to call often: one run at a time, and commands are applied at most once by id. */
export function flush() {
  flushing ??= doFlush().finally(() => { flushing = null; });
  return flushing;
}

async function doFlush() {
  const out = { applied: 0, rejected: [] };
  const batch = pending().slice(0, 100);
  if (batch.length) {
    let results;
    try {
      results = (await api('POST', '/sync/commands', {
        deviceId: deviceId(),
        commands: batch.map(({ id, type, jobId, assignmentId, taskId, usageId, baseVersion, payload, clientTime }) => ({ id, type, jobId, assignmentId, taskId, usageId, baseVersion, payload, clientTime })),
      })).data.results;
      markReachable(true);
    } catch (err) {
      if (isNetworkError(err)) markReachable(false);
      emit();
      return out; // still queued; a 401 has already asked the tech to sign in again
    }
    const byId = new Map(results.map((r) => [r.id, r]));
    const done = new Set();
    const refused = [];
    for (const c of batch) {
      const r = byId.get(c.id);
      if (!r || (r.status === 'rejected' && r.error?.status >= 500)) continue; // temporary: retry next time
      done.add(c.id);
      if (r.status === 'applied') out.applied++;
      else refused.push({ ...c, error: r.error, refusedAt: new Date().toISOString() });
    }
    // Re-read: the tech may have queued more while this batch was in flight.
    write(OUTBOX, pending().filter((c) => !done.has(c.id)));
    if (refused.length) write(REJECTED, [...rejected(), ...refused]);
    out.rejected.push(...refused);
  }
  out.applied += await flushUploads(out);
  if (out.applied || out.rejected.length) { lastSync = Date.now(); write('jms.field.lastSync', lastSync); }
  emit();
  if (batch.length === 100 && pending().length) return { ...out, ...(await doFlush()) }; // more than one batch queued
  return out;
}

// ---------------------------------------------------------------------------
// Photo and file queue (IndexedDB, since files do not fit in localStorage)
// ---------------------------------------------------------------------------

let dbp = null;
function idb() {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('jms-field', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('uploads', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}
async function store(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('uploads', mode);
    const req = fn(tx.objectStore('uploads'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

export const queuedUploads = async (jobId = null) => {
  const all = ((await store('readonly', (s) => s.getAll())) ?? []).filter((u) => !u.refused);
  uploadCount = all.length;
  return jobId ? all.filter((u) => u.jobId === jobId) : all;
};

/** Take a photo that was never uploaded off the phone (the tech's own mistake). */
export async function discardUpload(id) {
  await store('readwrite', (s) => s.delete(id));
  write(REJECTED, rejected().filter((r) => r.id !== id));
  await queuedUploads();
  emit();
}

/** Presign with the API, PUT the bytes straight to storage, then confirm. Throws on failure. */
export async function uploadNow(jobId, file, kind, tag, capturedAt = new Date(file.lastModified || Date.now()).toISOString(), location = null) {
  const contentType = file.type || 'application/octet-stream';
  const { data } = await api('POST', `/jobs/${jobId}/attachments`, {
    kind, filename: file.name, contentType, sizeBytes: file.size, tags: tag ? [tag] : [], capturedAt, ...(location ? { location } : {}),
  }, { 'idempotency-key': crypto.randomUUID() });
  const put = await fetch(data.upload.url, { method: 'PUT', headers: data.upload.headers, body: file });
  if (!put.ok) throw Object.assign(new Error(`storage refused the upload (${put.status})`), { status: put.status });
  await api('POST', `/attachments/${data.attachment.id}/complete`);
  markReachable(true);
  return data.attachment;
}

/** Keep a file on the phone to upload when there is signal again. */
export async function queueUpload(jobId, file, kind, tag, jobNumber, location = null) {
  await store('readwrite', (s) => s.put({
    id: crypto.randomUUID(), jobId, jobNumber, kind, tag, name: file.name, type: file.type, blob: file, location,
    capturedAt: new Date(file.lastModified || Date.now()).toISOString(), queuedAt: new Date().toISOString(),
  }));
  await queuedUploads();
  emit();
}

async function flushUploads(out) {
  let done = 0;
  for (const u of await queuedUploads()) {
    try {
      await uploadNow(u.jobId, new File([u.blob], u.name, { type: u.type }), u.kind, u.tag, u.capturedAt, u.location);
      done++;
      await store('readwrite', (s) => s.delete(u.id));
    } catch (err) {
      if (isNetworkError(err) && !err.status) { markReachable(false); break; }
      // Signed out, rate-limited, timeouts or a server/storage hiccup: keep the photo and try again next time.
      if (!err.status || err.status === 401 || err.status === 408 || err.status === 429 || err.status >= 500) break;
      // A definite no (job closed, not yours any more…): tell the tech, but keep the photo until they dismiss it.
      const refused = { id: u.id, type: 'upload', jobId: u.jobId, jobNumber: u.jobNumber, label: `Upload ${u.name}`,
        error: { status: err.status, code: err.body?.code ?? 'upload_failed', title: err.body?.title ?? err.message }, refusedAt: new Date().toISOString() };
      write(REJECTED, [...rejected(), refused]);
      out.rejected.push(refused);
      await store('readwrite', (s) => s.put({ ...u, refused: true }));
    }
  }
  await queuedUploads();
  return done;
}

queuedUploads().then(emit).catch(() => { /* IndexedDB unavailable (private mode): uploads just need signal */ });
