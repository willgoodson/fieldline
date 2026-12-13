// Light / dark theme. Loaded as a plain script in <head> so the right colours apply before first paint.
// "auto" follows the device; the choice is kept per browser.
(function () {
  var KEY = 'jms.theme';
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function pref() { try { return localStorage.getItem(KEY) || 'auto'; } catch (e) { return 'auto'; } }
  function apply() {
    var p = pref();
    var dark = p === 'dark' || (p === 'auto' && media && media.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    var b = document.getElementById('theme-toggle');
    if (b) {
      var label = { auto: 'Theme: automatic (follows this device)', light: 'Theme: light', dark: 'Theme: dark' }[p];
      b.textContent = { auto: '◐', light: '☀', dark: '☾' }[p];
      b.title = label + '. Click to change.';
      b.setAttribute('aria-label', label);
    }
  }
  apply();
  if (media && media.addEventListener) media.addEventListener('change', apply);
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(); });

  // A small button in each page's top bar (and on the sign-in card): automatic → light → dark.
  function mount() {
    if (document.getElementById('theme-toggle')) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.id = 'theme-toggle';
    b.className = 'theme-toggle';
    b.addEventListener('click', function () {
      var next = { auto: 'light', light: 'dark', dark: 'auto' }[pref()];
      try { localStorage.setItem(KEY, next); } catch (e) { /* private mode: this page only */ }
      apply();
    });
    var bar = document.querySelector('.topbar');
    if (bar) {
      var logout = document.getElementById('logout');
      bar.insertBefore(b, logout || null);
    } else {
      b.style.position = 'fixed'; b.style.top = '10px'; b.style.right = '10px';
      document.body.appendChild(b);
    }
    apply();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
