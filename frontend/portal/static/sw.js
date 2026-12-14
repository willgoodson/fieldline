// Service worker for the field app: keeps the app's own files on the phone so it opens with no signal.
// The build fills in CACHE (a new name for every build) and SHELL (the page, the manifest, the icons and every built,
// hashed file the page needs, including the map's chunk), see plugin.ts.
//
// Built files under /assets/ never change under the same name, so they are served from the saved copy first.
// The page itself is network first (a new version shows as soon as there is signal), falling back to the saved copy.
// API calls are not touched here: the app caches its own data (offline.ts) and queues changes.
const CACHE = '__CACHE__';
const SHELL = __SHELL__;

self.addEventListener('install', (e) => {
  // One missing file must not stop the rest from being saved.
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  // Every older shell cache (the earlier builds, including those from before the rename, which were called jms-field-shell-*) goes.
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('jms-field-shell-') || k.startsWith('fieldline-field-shell-')) && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const isPage = (p) => p === '/portal/' || p === '/portal/index.html';

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  const built = url.pathname.startsWith('/assets/');
  if (!built && !url.pathname.startsWith('/portal/')) return;
  if (url.pathname === '/portal/sw.js') return;
  e.respondWith((async () => {
    if (built) {
      const hit = await caches.match(e.request);
      if (hit) return hit;
    }
    try {
      const res = await fetch(e.request);
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(isPage(url.pathname) ? '/portal/' : e.request, copy));
      }
      return res;
    } catch {
      const hit = await caches.match(e.request, { ignoreSearch: true }) ?? (isPage(url.pathname) ? await caches.match('/portal/') : null);
      return hit ?? Response.error();
    }
  })());
});
