// Offline support for the field app.
//
// Reading: every GET the app makes is cached on the phone (localStorage), so the last known jobs, steps and forms
// still open with no signal. Writing: when the network is unreachable, booking status, steps, forms and new time &
// materials entries are queued as /sync/commands and replayed when the phone is back online. Photos and files are
// queued in IndexedDB and uploaded then. The server's rules win on replay. Anything it refuses is kept with the reason,
// so the tech can see it.
//
// The storage keys (fieldline.field.*) and the IndexedDB database (fieldline-field) were called jms.field.* and jms-field
// before the rename. migrate-storage.ts copies the old ones across on first load, so a phone with queued work keeps it.
import { reactive } from 'vue';
import { api, type Body } from '@/shared/api';
import { sendBytes } from '@/shared/upload';
import { migrateLegacyDatabase, NEW_DB } from '@/shared/migrate-storage';

const OUTBOX = 'fieldline.field.outbox';
const REJECTED = 'fieldline.field.rejected';
const CACHE = 'fieldline.field.cache:';
const DEVICE = 'fieldline.field.device';
const LAST_SYNC = 'fieldline.field.lastSync';
const CACHE_DAYS = 7;

/** True when the request never reached the server (no signal, DNS, server down), as opposed to an API answer. */
export const isNetworkError = (err: unknown): boolean => !(err && typeof (err as { status?: unknown }).status === 'number');

/** A change made on the phone, waiting to be sent as a /sync/commands entry. `label` and `jobNumber` are only for the screen. */
export interface QueuedCommand {
  id: string;
  clientTime: string;
  type: string;
  jobId?: string;
  assignmentId?: string;
  taskId?: string;
  usageId?: string;
  baseVersion?: number;
  payload?: Record<string, unknown>;
  label?: string;
  jobNumber?: string;
}
/** What the server (or storage) said no to. For a refused photo `type` is "upload" and `id` is the IndexedDB record. */
export interface Refused {
  id: string;
  type: string;
  jobId?: string;
  jobNumber?: string;
  label?: string;
  payload?: Record<string, unknown>;
  error?: { status?: number; code?: string; title?: string; details?: { failures?: { message: string }[] } };
  refusedAt: string;
}
/** A photo or file waiting in IndexedDB. */
export interface QueuedUpload {
  id: string;
  jobId: string;
  jobNumber?: string;
  kind: string;
  tag: string;
  name: string;
  type: string;
  blob: Blob;
  location: GeoPoint | null;
  capturedAt: string;
  queuedAt: string;
  refused?: boolean;
}
export interface GeoPoint { type: 'Point'; coordinates: [number, number] }
export interface SyncStatus { online: boolean; pending: number; rejected: number; lastSync: number }

function read<T>(key: string, fallback: T): T {
  try { return (JSON.parse(localStorage.getItem(key) ?? 'null') as T | null) ?? fallback; } catch { return fallback; }
}
function write(key: string, value: unknown): boolean {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

let reachable = navigator.onLine;
let lastSync = read<number>(LAST_SYNC, 0);
let uploadCount = 0;

/** The same numbers as status(), reactive, for the sync pill and the refused list. */
export const syncState = reactive<{ online: boolean; pending: number; refused: Refused[]; lastSync: number; version: number }>({
  online: reachable, pending: 0, refused: [], lastSync, version: 0,
});

type Listener = (s: SyncStatus) => void;
const listeners = new Set<Listener>();
/** Subscribe to queue and connection changes. */
export const onChange = (fn: Listener): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export const pending = (): QueuedCommand[] => read<QueuedCommand[]>(OUTBOX, []);
export const rejected = (): Refused[] => read<Refused[]>(REJECTED, []);
export const pendingFor = (jobId: string): QueuedCommand[] => pending().filter((c) => c.jobId === jobId);

export function status(): SyncStatus {
  return { online: reachable, pending: pending().length + uploadCount, rejected: rejected().length, lastSync };
}

function emit(): void {
  const s = status();
  syncState.online = s.online;
  syncState.pending = s.pending;
  syncState.refused = rejected();
  syncState.lastSync = s.lastSync;
  syncState.version++;
  for (const fn of listeners) try { fn(s); } catch { /* a listener's problem, not ours */ }
}

function markReachable(ok: boolean): void {
  if (ok !== reachable) { reachable = ok; emit(); }
}
window.addEventListener('online', () => { reachable = true; emit(); void flush(); });
window.addEventListener('offline', () => { reachable = false; emit(); });

// ---------------------------------------------------------------------------
// Read cache
// ---------------------------------------------------------------------------

export interface Cached<T> { data: T; stale: boolean; at: number }

/**
 * GET with an offline fallback. `key` names the cache entry (the same names as before: `job:<id>`, `work`, …) and
 * `fetcher` is the typed API call. Returns `{ data, stale, at }`; `stale` is true when the answer came from the phone's
 * cache because the server could not be reached. API errors (403, 404…) are thrown as usual.
 */
export async function cachedGet<T>(key: string, fetcher: () => Promise<{ data: T }>): Promise<Cached<T>> {
  try {
    const { data } = await fetcher();
    markReachable(true);
    if (!write(CACHE + key, { at: Date.now(), data })) pruneCache(0);
    return { data, stale: false, at: Date.now() };
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    markReachable(false);
    const hit = read<{ at: number; data: T } | null>(CACHE + key, null);
    if (!hit) throw Object.assign(new Error('No signal, and this has not been opened on this phone before.'), { offline: true });
    return { data: hit.data, stale: true, at: hit.at };
  }
}

/** GET of a path that is built at run time (the notes thread pages through its own links). */
export const getPath = (path: string): Promise<{ data: unknown }> =>
  (api.get as unknown as (p: string) => Promise<{ data: unknown }>)(path);

/** The last cached value for a key, without touching the network. */
export const cachedValue = <T>(key: string): T | null => read<{ data: T } | null>(CACHE + key, null)?.data ?? null;
export const remember = (key: string, data: unknown): boolean => write(CACHE + key, { at: Date.now(), data });

/** Drops cached entries older than `days`, so the phone's storage never fills up with old jobs. */
export function pruneCache(days = CACHE_DAYS): void {
  const cutoff = Date.now() - days * 86_400_000;
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith(CACHE)) continue;
    if ((read<{ at?: number } | null>(k, null)?.at ?? 0) < cutoff || (days === 0 && k.startsWith(`${CACHE}job:`))) localStorage.removeItem(k);
  }
}

// ---------------------------------------------------------------------------
// Command queue
// ---------------------------------------------------------------------------

const deviceId = (): string => {
  let id = localStorage.getItem(DEVICE);
  if (!id) { id = `field-${crypto.randomUUID()}`; localStorage.setItem(DEVICE, id); }
  return id;
};

/**
 * Queue a sync command, for example `{ type: 'transition', jobId, payload: { transition }, label: 'Start work', jobNumber }`.
 * The id doubles as the idempotency key: the server applies a command with a given id at most once.
 */
export function enqueue(cmd: Omit<QueuedCommand, 'id' | 'clientTime'> & { id?: string }): QueuedCommand {
  const full: QueuedCommand = { id: crypto.randomUUID(), clientTime: new Date().toISOString(), ...cmd };
  write(OUTBOX, [...pending(), full]);
  emit();
  return full;
}

export function dismissRejected(id: string | null = null): void {
  const gone = id ? rejected().filter((r) => r.id === id) : rejected();
  write(REJECTED, id ? rejected().filter((r) => r.id !== id) : []);
  // A refused photo stays on the phone until the tech dismisses it.
  for (const r of gone) if (r.type === 'upload') void store('readwrite', (st) => st.delete(r.id)).then(() => queuedUploads()).then(emit).catch(() => {});
  emit();
}

/** Put a refused upload back in the queue (e.g. after the job was reopened). */
export async function retryUpload(id: string): Promise<FlushResult> {
  const u = await store<QueuedUpload | undefined>('readonly', (st) => st.get(id));
  if (u) await store('readwrite', (st) => st.put({ ...u, refused: false }));
  write(REJECTED, rejected().filter((r) => r.id !== id));
  await queuedUploads();
  emit();
  return flush();
}

/** Where the phone is, best effort: a recent fix if there is one, never more than a few seconds' wait. Null without permission. */
export function currentPoint(): Promise<GeoPoint | null> {
  if (!navigator.geolocation) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 4000);
    const done = (v: GeoPoint | null) => { clearTimeout(timer); resolve(v); };
    navigator.geolocation.getCurrentPosition(
      (pos) => done({ type: 'Point', coordinates: [Number(pos.coords.longitude.toFixed(6)), Number(pos.coords.latitude.toFixed(6))] }),
      () => done(null),
      { enableHighAccuracy: false, maximumAge: 120_000, timeout: 4000 },
    );
  });
}

export interface FlushResult { applied: number; rejected: Refused[] }
interface SyncResult { id: string; status: string; error?: Refused['error'] }

let flushing: Promise<FlushResult> | null = null;
/** Send everything queued. Safe to call often: one run at a time, and commands are applied at most once by id. */
export function flush(): Promise<FlushResult> {
  flushing ??= doFlush().finally(() => { flushing = null; });
  return flushing;
}

async function doFlush(): Promise<FlushResult> {
  const out: FlushResult = { applied: 0, rejected: [] };
  const batch = pending().slice(0, 100);
  if (batch.length) {
    let results: SyncResult[];
    try {
      const body = {
        deviceId: deviceId(),
        commands: batch.map(({ id, type, jobId, assignmentId, taskId, usageId, baseVersion, payload, clientTime }) => ({ id, type, jobId, assignmentId, taskId, usageId, baseVersion, payload, clientTime })),
      };
      results = (await api.post('/sync/commands', { body: body as unknown as Body<'/sync/commands', 'post'> })).data.results as unknown as SyncResult[];
      markReachable(true);
    } catch (err) {
      if (isNetworkError(err)) markReachable(false);
      emit();
      return out; // still queued; a 401 has already asked the tech to sign in again
    }
    const byId = new Map(results.map((r) => [r.id, r]));
    const done = new Set<string>();
    const refused: Refused[] = [];
    for (const c of batch) {
      const r = byId.get(c.id);
      if (!r || (r.status === 'rejected' && (r.error?.status ?? 0) >= 500)) continue; // temporary: retry next time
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
  if (out.applied || out.rejected.length) { lastSync = Date.now(); write(LAST_SYNC, lastSync); }
  emit();
  if (batch.length === 100 && pending().length) { const more = await doFlush(); return { applied: out.applied + more.applied, rejected: [...out.rejected, ...more.rejected] }; } // more than one batch queued
  return out;
}

// ---------------------------------------------------------------------------
// Photo and file queue (IndexedDB, since files do not fit in localStorage)
// ---------------------------------------------------------------------------

let dbp: Promise<IDBDatabase> | null = null;
function idb(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    // Photos queued under the old database name are copied over before the first read.
    migrateLegacyDatabase().catch(() => null).then(() => {
      const req = indexedDB.open(NEW_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('uploads', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  });
  return dbp;
}
async function store<T = unknown>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest | undefined): Promise<T> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('uploads', mode);
    const req = fn(tx.objectStore('uploads'));
    tx.oncomplete = () => resolve(req?.result as T);
    tx.onerror = () => reject(tx.error);
  });
}

/** The photos and files waiting to upload (not the refused ones, which stay on the phone until dismissed). */
export const queuedUploads = async (jobId: string | null = null): Promise<QueuedUpload[]> => {
  const all = ((await store<QueuedUpload[] | undefined>('readonly', (s) => s.getAll())) ?? []).filter((u) => !u.refused);
  uploadCount = all.length;
  return jobId ? all.filter((u) => u.jobId === jobId) : all;
};

/** Take a photo that was never uploaded off the phone (the tech's own mistake). */
export async function discardUpload(id: string): Promise<void> {
  await store('readwrite', (s) => s.delete(id));
  write(REJECTED, rejected().filter((r) => r.id !== id));
  await queuedUploads();
  emit();
}

/** Ask the API where to upload, PUT the bytes there (S3 or this server), then confirm. Throws on failure. */
export async function uploadNow(
  jobId: string, file: File, kind: string, tag: string,
  capturedAt = new Date(file.lastModified || Date.now()).toISOString(), location: GeoPoint | null = null,
) {
  const contentType = file.type || 'application/octet-stream';
  const body = { kind, filename: file.name, contentType, sizeBytes: file.size, tags: tag ? [tag] : [], capturedAt, ...(location ? { location } : {}) };
  const { data } = await api.post('/jobs/{id}/attachments', {
    path: { id: jobId }, body: body as unknown as Body<'/jobs/{id}/attachments', 'post'>, headers: { 'idempotency-key': crypto.randomUUID() },
  });
  await sendBytes(data.upload, file); // a presigned storage URL or this server's own upload URL: same call
  await api.post('/attachments/{id}/complete', { path: { id: data.attachment.id } });
  markReachable(true);
  return data.attachment;
}

/** Keep a file on the phone to upload when there is signal again. */
export async function queueUpload(jobId: string, file: File, kind: string, tag: string, jobNumber: string, location: GeoPoint | null = null): Promise<void> {
  const record: QueuedUpload = {
    id: crypto.randomUUID(), jobId, jobNumber, kind, tag, name: file.name, type: file.type, blob: file, location,
    capturedAt: new Date(file.lastModified || Date.now()).toISOString(), queuedAt: new Date().toISOString(),
  };
  await store('readwrite', (s) => s.put(record));
  await queuedUploads();
  emit();
}

async function flushUploads(out: FlushResult): Promise<number> {
  let done = 0;
  for (const u of await queuedUploads()) {
    try {
      await uploadNow(u.jobId, new File([u.blob], u.name, { type: u.type }), u.kind, u.tag, u.capturedAt, u.location);
      done++;
      await store('readwrite', (s) => s.delete(u.id));
    } catch (err) {
      const e = err as { status?: number; body?: { code?: string; title?: string } | null; message?: string };
      if (isNetworkError(err)) { markReachable(false); break; }
      // Signed out, rate-limited, timeouts or a server/storage hiccup: keep the photo and try again next time.
      const status = e.status as number;
      if (status === 401 || status === 408 || status === 429 || status >= 500) break;
      // A definite no (job closed, not yours any more…): tell the tech, but keep the photo until they dismiss it.
      const refused: Refused = {
        id: u.id, type: 'upload', jobId: u.jobId, jobNumber: u.jobNumber, label: `Upload ${u.name}`,
        error: { status, code: e.body?.code ?? 'upload_failed', title: e.body?.title ?? e.message }, refusedAt: new Date().toISOString(),
      };
      write(REJECTED, [...rejected(), refused]);
      out.rejected.push(refused);
      await store('readwrite', (s) => s.put({ ...u, refused: true }));
    }
  }
  await queuedUploads();
  return done;
}

queuedUploads().then(emit).catch(() => { /* IndexedDB unavailable (private mode): uploads just need signal */ });
emit();
