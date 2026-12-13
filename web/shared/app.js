// Shared helpers for the JMS web clients (dispatch board, workflow admin, operations, setup, field app).
// Every page is a plain client of the public API: no private endpoints.

export const $ = (sel, root = document) => root.querySelector(sel);


/** Small DOM builder: el('div', { class: 'x', onclick }, child, 'text', [more]). */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

export function toast(msg, kind = '') {
  let box = $('#toasts');
  if (!box) document.body.append((box = el('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' })));
  const t = el('div', { class: `toast ${kind}`, role: 'status' }, msg);
  box.append(t);
  setTimeout(() => t.remove(), kind ? 7000 : 3500);
}

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.title ?? `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** Problem details as one readable line, including why a guarded transition is blocked. */
export function describeError(err) {
  const failures = err.body?.details?.failures;
  if (failures?.length) return `${err.message}: ${failures.map((f) => f.message).join('; ')}`;
  const problems = err.body?.details?.problems;
  if (problems?.length) return `${err.message}: ${problems.map((p) => (typeof p === 'string' ? p : `${p.path} ${p.message}`)).join('; ')}`;
  return err.body?.detail ? `${err.message}: ${err.body.detail}` : err.message;
}

// ---------------------------------------------------------------------------
// Sign-in session
//
// The session is { access, refresh, accessExp, refreshExp } (expiries in ms). It lives in localStorage, so every tab
// shares it and a job link opened in a new tab is already signed in; tabs keep in step through the `storage` event.
// When a page's "keep me signed in" box is unticked it lives in sessionStorage instead (this tab only).
// People get a refresh token: the access token is renewed silently shortly before it expires and on a 401, once per
// moment across all tabs, and the request is retried once. Only a refresh the server refuses signs you out; no signal
// or a server hiccup leaves the session alone, so the field app's offline queue replays once signal is back.
// ---------------------------------------------------------------------------

const SESSION_KEY = 'jms.session';
const LEGACY_TOKEN_KEY = 'jms.token';
const REFRESH_EARLY_MS = 120_000;

const jwtExp = (jwt) => {
  try { return JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp * 1000; } catch { return 0; }
};
const parse = (raw) => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };

function readSession() {
  const s = parse(sessionStorage.getItem(SESSION_KEY)) ?? parse(localStorage.getItem(SESSION_KEY));
  if (s?.access) return s;
  // A token saved by an older version of this page: no refresh token, it simply runs out.
  const legacy = sessionStorage.getItem(LEGACY_TOKEN_KEY) ?? localStorage.getItem(LEGACY_TOKEN_KEY);
  return legacy ? { access: legacy, refresh: null, accessExp: jwtExp(legacy), refreshExp: 0 } : null;
}
const persisted = () => sessionStorage.getItem(SESSION_KEY) === null;

function writeSession(s, remember = persisted()) {
  for (const k of [LEGACY_TOKEN_KEY]) { sessionStorage.removeItem(k); localStorage.removeItem(k); }
  if (remember) {
    sessionStorage.removeItem(SESSION_KEY);
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  } else {
    localStorage.removeItem(SESSION_KEY);
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
  }
  scheduleRefresh();
  notify();
}

function clearSession() {
  for (const k of [SESSION_KEY, LEGACY_TOKEN_KEY]) { sessionStorage.removeItem(k); localStorage.removeItem(k); }
  clearTimeout(refreshTimer);
  notify();
}

const fromTokenResponse = (t) => ({
  access: t.access_token,
  refresh: t.refresh_token ?? null,
  accessExp: jwtExp(t.access_token) || Date.now() + t.expires_in * 1000,
  refreshExp: t.refresh_expires_in ? Date.now() + t.refresh_expires_in * 1000 : 0,
});

const listeners = new Set();
/** `remote` is true when another tab made the change. */
function notify(remote = false) {
  const s = readSession();
  for (const fn of listeners) try { fn(s, { remote }); } catch { /* a listener's problem */ }
  window.dispatchEvent(new CustomEvent('jms:session', { detail: { signedIn: !!s, remote } }));
}

/** The server refused the refresh token: the session is over. */
class SessionEnded extends Error {}

async function postToken(body) {
  return fetch('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function runRefresh(staleRefresh) {
  const cur = readSession();
  if (!cur?.refresh) throw new SessionEnded('No refresh token');
  // Another tab already refreshed while this one waited for the lock.
  if (cur.refresh !== staleRefresh && cur.accessExp - Date.now() > REFRESH_EARLY_MS / 2) return cur;
  const res = await postToken({ grant_type: 'refresh_token', refresh_token: cur.refresh }); // no signal: throws, session kept
  if (res.status === 400 || res.status === 401) {
    if (readSession()?.refresh === cur.refresh) clearSession();
    throw new SessionEnded('Refresh refused');
  }
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null)); // rate limit or server trouble: try later
  const next = fromTokenResponse(await res.json());
  writeSession(next);
  return next;
}

let inflight = null;
/** Single-flight refresh: one per tab, and one at a time across tabs where the browser has Web Locks. */
function refreshSession() {
  const stale = readSession()?.refresh;
  inflight ??= (navigator.locks ? navigator.locks.request('jms.session.refresh', () => runRefresh(stale)) : runRefresh(stale))
    .finally(() => { inflight = null; });
  return inflight;
}

let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  const s = readSession();
  if (!s?.refresh) return;
  const wait = Math.min(Math.max(s.accessExp - Date.now() - REFRESH_EARLY_MS, 5_000), 2 ** 31 - 1);
  refreshTimer = setTimeout(() => {
    const now = readSession();
    if (!now?.refresh || now.accessExp - Date.now() > REFRESH_EARLY_MS) return scheduleRefresh();
    refreshSession().catch((err) => {
      if (err instanceof SessionEnded) { auth.onExpired('Your sign-in has ended. Sign in again.'); clearSession(); }
      else refreshTimer = setTimeout(scheduleRefresh, 60_000); // no signal: try again in a minute
    });
  }, wait);
}

// Another tab signed in, refreshed or signed out.
window.addEventListener('storage', (e) => {
  if (e.key === SESSION_KEY || e.key === LEGACY_TOKEN_KEY || e.key === null) { scheduleRefresh(); notify(true); }
});
scheduleRefresh();

export const auth = {
  /** The current access token, or null. It may have expired; api() renews it. */
  get token() { return readSession()?.access ?? null; },
  /** The whole session: { access, refresh, accessExp, refreshExp }, or null. */
  get session() { return readSession(); },
  /** Called when the API says the sign-in is no longer valid. Pages replace this. */
  onExpired: () => {},
  /** Subscribe to sign-in, refresh and sign-out, in this tab or another: fn(session | null, { remote }). Returns an unsubscribe function. */
  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  /** Client ID and secret. People also get a refresh token, so the sign-in lasts (services just get an access token). */
  async login(clientId, secret, { remember = true, deviceLabel } = {}) {
    const res = await postToken({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret, issue_refresh: true, ...(deviceLabel ? { device_label: deviceLabel } : {}) });
    if (!res.ok) throw new Error('Client ID or secret is wrong, or the client is inactive.');
    writeSession(fromTokenResponse(await res.json()), remember);
  },
  /** One-time sign-in code from an admin, e.g. K7QF-M2XR. */
  async loginWithCode(code, { remember = true, deviceLabel } = {}) {
    const res = await postToken({ grant_type: 'urn:field-jms:sign-in-code', code, ...(deviceLabel ? { device_label: deviceLabel } : {}) });
    const body = await res.json().catch(() => null);
    if (res.status === 429) throw new Error(body?.error_description ?? 'Too many attempts. Wait a few minutes and try again.');
    if (!res.ok) throw new Error(body?.error_description ?? 'That code did not work. Check it, or ask your admin for a new one.');
    writeSession(fromTokenResponse(body), remember);
  },
  /** Renews the access token now. Resolves to the new session; rejects with no signal or if the sign-in has ended. */
  refresh: () => refreshSession(),
  /** Forget the session on this device only (no server call). */
  clear() { clearSession(); },
  /** Sign out: ends this device's session on the server too (best effort), then forgets it. */
  async logout() {
    const s = readSession();
    clearSession();
    if (s?.refresh) {
      await fetch('/me/sessions/current', { method: 'DELETE', headers: { authorization: `Bearer ${s.access}` }, keepalive: true }).catch(() => {});
    }
  },
};

function expire() {
  auth.onExpired('Your session expired. Sign in again.');
  clearSession();
  return new ApiError(401, null);
}

export async function api(method, path, body, headers = {}) {
  // Renew shortly before expiry. With no signal this fails quietly and the request below reports it.
  const s = readSession();
  if (s?.refresh && s.accessExp - Date.now() < REFRESH_EARLY_MS / 2) {
    try { await refreshSession(); } catch (err) { if (err instanceof SessionEnded) throw expire(); }
  }
  const send = (token) => fetch(path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const used = auth.token;
  let res = await send(used);
  if (res.status === 401 && readSession()?.refresh) {
    // Another tab may already hold a newer token; otherwise renew it. Then try once more.
    if (auth.token === used) {
      try { await refreshSession(); } catch (err) { if (err instanceof SessionEnded) throw expire(); throw err; }
    }
    res = await send(auth.token);
  }
  if (res.status === 401) throw expire();
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return { data, etag: res.headers.get('etag') };
}

/**
 * Sign-in flow shared by every page: shows `#login` until a token works, then `#app`.
 * `onReady(me)` runs once signed in; `allow(me)` can refuse a role with a message.
 * `offlineMe()` may return the last known `/me` so a page can open with no network (the field app does).
 */
export function startApp({ onReady, allow = () => null, offlineMe = () => null }) {
  const show = (signedIn, message = '') => {
    $('#login').hidden = signedIn;
    $('#app').hidden = !signedIn;
    $('#login-error').textContent = message;
  };
  const signOut = (message) => { auth.clear(); show(false, message); };
  auth.onExpired = signOut;

  let booted = false;
  const boot = async () => {
    let me;
    try {
      me = (await api('GET', '/me')).data;
    } catch (err) {
      if (err.status === 401) return; // onExpired already showed the sign-in form
      me = auth.token && err.status === undefined ? offlineMe() : null;
      if (!me) return show(false, 'Could not reach the server.');
    }
    const refusal = allow(me);
    if (refusal) return signOut(refusal);
    show(true);
    const who = $('#whoami');
    if (who) who.textContent = `${me.name} (${me.role})`;
    booted = true;
    await onReady(me);
  };

  const form = $('#login-form');
  // Every page's sign-in form also offers the one-time code page, which comes back here afterwards.
  if (!form.querySelector('.signin-code-link')) {
    const next = `${location.pathname}${location.search}${location.hash}`;
    form.append(el('p', { class: 'muted signin-code-link' },
      el('a', { href: `/signin/?next=${encodeURIComponent(next)}` }, 'Have a sign-in code?')));
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    $('#login-error').textContent = '';
    try {
      // Pages without a "keep me signed in" box share the sign-in across tabs; an unticked box keeps it to this tab.
      await auth.login(f.client_id.value.trim(), f.client_secret.value, { remember: f.remember ? f.remember.checked : true });
      f.client_secret.value = '';
      await boot();
    } catch (err) {
      $('#login-error').textContent = err.message;
    }
  });
  $('#logout')?.addEventListener('click', () => { show(false); auth.logout(); });
  // Signed in or out in another tab: follow along. (Booting again after a sign-in elsewhere needs a reload, since
  // onReady may set up the page only once.)
  auth.onChange((s, { remote }) => {
    if (!remote) return;
    if (!s && !$('#app').hidden) show(false, 'You were signed out in another tab.');
    else if (s && !$('#login').hidden) { if (booted) location.reload(); else boot(); }
  });
  if (auth.token) boot(); else show(false);
  // A token that has already expired is not "your session expired" news on first load.
  auth.onExpired = (message) => signOut(document.readyState === 'complete' && !$('#app').hidden ? message : '');
}

export const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
export const humanize = (s) => String(s ?? '').replaceAll('_', ' ');

/** A job address object as one line, in postal order (the database keeps its keys sorted, so plain Object.values reads "Austin, TX, 12 Oak St"). */
export function addressText(a) {
  if (!a || typeof a !== 'object') return '';
  const order = ['line1', 'line2', 'street', 'unit', 'city', 'state', 'postcode', 'zip', 'country'];
  const keys = [...order.filter((k) => k in a), ...Object.keys(a).filter((k) => !order.includes(k))];
  return keys.map((k) => a[k]).filter((v) => typeof v === 'string' || typeof v === 'number').map(String).filter((v) => v.trim()).join(', ');
}
