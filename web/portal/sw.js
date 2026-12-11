// Service worker for the field app: keeps the app's own files on the phone so it opens with no signal.
// Network first (so a new version shows as soon as there is signal), falling back to the saved copy.
// API calls are not touched here: the app caches its own data (offline.js) and queues changes.
const CACHE = 'jms-field-shell-v2';
const SHELL = ['/portal/', '/portal/portal.js', '/portal/offline.js', '/portal/portal.css', '/shared/app.js', '/shared/fields.js', '/shared/base.css'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('jms-field-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/portal/') && !url.pathname.startsWith('/shared/')) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(url.pathname === '/portal/index.html' ? '/portal/' : e.request, copy));
      }
      return res;
    } catch {
      const hit = await caches.match(e.request, { ignoreSearch: true }) ?? (url.pathname === '/portal/' || url.pathname === '/portal/index.html' ? await caches.match('/portal/') : null);
      return hit ?? Response.error();
    }
  })());
});
