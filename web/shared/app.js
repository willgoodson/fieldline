// Shared helpers for the JMS web clients (dispatch board, workflow admin, operations, setup, field app).
// Every page is a plain client of the public API: no private endpoints.

export const $ = (sel, root = document) => root.querySelector(sel);

const TOKEN_KEY = 'jms.token';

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

export const auth = {
  // Tab-only by default. A page can offer "keep me signed in" (the field app does), which keeps it on the device.
  get token() { return sessionStorage.getItem(TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY); },
  /** Called when the API says the token is no longer valid. Pages replace this. */
  onExpired: () => {},
  async login(clientId, secret, { remember = false } = {}) {
    const res = await fetch('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }),
    });
    if (!res.ok) throw new Error('Client ID or secret is wrong, or the client is inactive.');
    const token = (await res.json()).access_token;
    sessionStorage.setItem(TOKEN_KEY, token);
    if (remember) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY);
  },
  clear() { sessionStorage.removeItem(TOKEN_KEY); localStorage.removeItem(TOKEN_KEY); },
};

export async function api(method, path, body, headers = {}) {
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${auth.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    auth.clear();
    auth.onExpired('Your session expired. Sign in again.');
    throw new ApiError(401, null);
  }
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
    await onReady(me);
  };

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    $('#login-error').textContent = '';
    try {
      await auth.login(f.client_id.value.trim(), f.client_secret.value, { remember: !!f.remember?.checked });
      f.client_secret.value = '';
      await boot();
    } catch (err) {
      $('#login-error').textContent = err.message;
    }
  });
  $('#logout')?.addEventListener('click', () => signOut());
  if (auth.token) boot(); else show(false);
  // A token that has already expired is not "your session expired" news on first load.
  auth.onExpired = (message) => signOut(document.readyState === 'complete' && !$('#app').hidden ? message : '');
}

export const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
export const humanize = (s) => String(s ?? '').replaceAll('_', ' ');
