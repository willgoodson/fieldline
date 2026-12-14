// One-time move of this browser's saved data from the names used before the rename (jms.*, jms-field) to the
// Fieldline ones, so people stay signed in and the field app keeps its queued work (commands, photos, form drafts).
// Safe to run on every load and from several tabs at once: it only copies a key that has no new copy yet.

const OLD_PREFIX = 'jms.';
const NEW_PREFIX = 'fieldline.';
export const OLD_DB = 'jms-field';
export const NEW_DB = 'fieldline-field';
const STORE = 'uploads';

function moveKeys(area: Storage): void {
  const old: string[] = [];
  for (let i = 0; i < area.length; i++) {
    const k = area.key(i);
    if (k?.startsWith(OLD_PREFIX)) old.push(k);
  }
  for (const k of old) {
    const next = NEW_PREFIX + k.slice(OLD_PREFIX.length);
    const v = area.getItem(k);
    if (v !== null && area.getItem(next) === null) area.setItem(next, v);
    area.removeItem(k);
  }
}

/** Moves every `jms.*` localStorage and sessionStorage entry to `fieldline.*` and removes the old one. Synchronous. */
export function migrateLegacyKeys(): void {
  for (const area of [() => localStorage, () => sessionStorage]) {
    try { moveKeys(area()); } catch { /* storage blocked (private mode): nothing to move */ }
  }
}

const reqDone = <T>(req: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
const txDone = (tx: IDBTransaction): Promise<void> => new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });

/** Opens the old database only if it exists (an upgrade event means it did not: abort so none is created). */
function openOld(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try { req = indexedDB.open(OLD_DB); } catch { resolve(null); return; }
    let absent = false;
    req.onupgradeneeded = () => { absent = true; req.transaction?.abort(); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = (e) => { if (absent) e.preventDefault(); resolve(null); };
    req.onblocked = () => resolve(null);
  });
}

/** Copies the queued photos and files from `jms-field` to `fieldline-field`, then empties and deletes the old database. */
export async function migrateLegacyDatabase(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const old = await openOld();
  if (!old) return;
  try {
    let records: unknown[] = [];
    if (old.objectStoreNames.contains(STORE)) records = await reqDone(old.transaction(STORE, 'readonly').objectStore(STORE).getAll());
    if (records.length) {
      const next = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(NEW_DB, 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' }); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const tx = next.transaction(STORE, 'readwrite');
        const os = tx.objectStore(STORE);
        // `add` refuses an id that already has a new copy (a half-finished earlier run); that one is kept as it is.
        for (const rec of records) os.add(rec).onerror = (e) => e.preventDefault();
        await txDone(tx);
      } finally { next.close(); }
      // Empty the old store before deleting, so a delete that is held up by another tab cannot bring the photos back.
      const tx = old.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).clear();
      await txDone(tx);
    }
  } finally { old.close(); }
  await new Promise<void>((resolve) => {
    const del = indexedDB.deleteDatabase(OLD_DB);
    del.onsuccess = del.onerror = del.onblocked = () => resolve();
  });
}

// The localStorage part runs as soon as this module is imported, before any page code reads a key.
migrateLegacyKeys();
