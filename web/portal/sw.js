// Service worker for the field app: keeps the app's own files on the phone so it opens with no signal.
// Network first (so a new version shows as soon as there is signal), falling back to the saved copy.
// API calls are not touched here: the app caches its own data (offline.js) and queues changes.
const CACHE = 'jms-field-shell-v3';
const SHELL = [
  '/portal/', '/portal/portal.js', '/portal/offline.js', '/portal/portal.css',
  '/portal/flow.js', '/portal/checklist.js', '/portal/gallery.js', '/portal/drafts.js', '/portal/today-map.js',
  '/portal/manifest.webmanifest', '/portal/icons/icon.svg', '/portal/icons/icon-192.png', '/portal/icons/icon-512.png',
  '/shared/app.js', '/shared/fields.js', '/shared/base.css', '/shared/theme.js', '/shared/comments.js', '/shared/evidence.js',
  '/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css',
];
const OWN = ['/portal/', '/shared/', '/vendor/leaflet/'];

self.addEventListener('install', (e) => {
  // One missing file (say, a module another release dropped) must not stop the rest from being saved.
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('jms-field-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (!OWN.some((p) => url.pathname.startsWith(p))) return;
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
