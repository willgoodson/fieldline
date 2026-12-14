// Inlined into every page's <head> by vite.config.ts, so the theme is right before first paint. The Vue side of the
// same behaviour (the toggle button) is theme.ts; both use the key `fieldline.theme` (the old `jms.theme` is still read until migrate-storage.ts moves it) and set data-theme on <html>.
(function () {
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var pref = 'auto';
  try { pref = localStorage.getItem('fieldline.theme') || localStorage.getItem('jms.theme') || 'auto'; } catch (e) { /* private mode */ }
  var dark = pref === 'dark' || (pref === 'auto' && media && media.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
