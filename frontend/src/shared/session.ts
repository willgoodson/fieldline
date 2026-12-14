// Sign-in session: the same storage keys, refresh rules and tab sharing as the plain-JS pages (web/shared/app.js),
// so a session started on one kind of page carries over to the other.
//
// The session is { access, refresh, accessExp, refreshExp } (expiries in ms). It lives in localStorage, so every tab
// shares it and a job link opened in a new tab is already signed in; tabs keep in step through the `storage` event.
// When "keep me signed in" is unticked it lives in sessionStorage instead (this tab only).
// People get a refresh token: the access token is renewed silently shortly before it expires and on a 401, once per
// moment across all tabs, and the request is retried once. Only a refresh the server refuses signs you out; no signal
// or a server hiccup leaves the session alone, so the field app's offline queue replays once signal is back.
import { shallowRef } from 'vue';
import './migrate-storage';
import { ApiError, type Problem } from './problem';

export interface Session {
  access: string;
  refresh: string | null;
  accessExp: number;
  refreshExp: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  refresh_expires_in?: number;
  error_description?: string;
}

const SESSION_KEY = 'fieldline.session';
const LEGACY_TOKEN_KEY = 'fieldline.token';
/** Renew this long before the access token runs out. */
export const REFRESH_EARLY_MS = 120_000;

/** The server refused the refresh token: the session is over. */
export class SessionEnded extends Error {}

const jwtExp = (jwt: string): number => {
  try {
    const part = jwt.split('.')[1] ?? '';
    return (JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as { exp: number }).exp * 1000;
  } catch { return 0; }
};
const parse = (raw: string | null): Session | null => { try { return raw ? (JSON.parse(raw) as Session) : null; } catch { return null; } };

export function readSession(): Session | null {
  const s = parse(sessionStorage.getItem(SESSION_KEY)) ?? parse(localStorage.getItem(SESSION_KEY));
  if (s?.access) return s;
  // A token saved by an older version of the page: no refresh token, it simply runs out.
  const legacy = sessionStorage.getItem(LEGACY_TOKEN_KEY) ?? localStorage.getItem(LEGACY_TOKEN_KEY);
  return legacy ? { access: legacy, refresh: null, accessExp: jwtExp(legacy), refreshExp: 0 } : null;
}
const persisted = () => sessionStorage.getItem(SESSION_KEY) === null;

/** Reactive copy of the stored session. Updated whenever this tab or another one changes it. */
export const session = shallowRef<Session | null>(readSession());

type Listener = (s: Session | null, info: { remote: boolean }) => void;
const listeners = new Set<Listener>();

/** `remote` is true when another tab made the change. */
function notify(remote = false): void {
  const s = readSession();
  session.value = s;
  for (const fn of listeners) try { fn(s, { remote }); } catch { /* a listener's problem */ }
  window.dispatchEvent(new CustomEvent('fieldline:session', { detail: { signedIn: !!s, remote } }));
}

function writeSession(s: Session, remember = persisted()): void {
  sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  localStorage.removeItem(LEGACY_TOKEN_KEY);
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

export function clearSession(): void {
  for (const k of [SESSION_KEY, LEGACY_TOKEN_KEY]) { sessionStorage.removeItem(k); localStorage.removeItem(k); }
  clearTimeout(refreshTimer);
  notify();
}

const fromTokenResponse = (t: TokenResponse): Session => ({
  access: t.access_token,
  refresh: t.refresh_token ?? null,
  accessExp: jwtExp(t.access_token) || Date.now() + t.expires_in * 1000,
  refreshExp: t.refresh_expires_in ? Date.now() + t.refresh_expires_in * 1000 : 0,
});

const postToken = (body: Record<string, unknown>) =>
  fetch('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function runRefresh(staleRefresh: string | null | undefined): Promise<Session> {
  const cur = readSession();
  if (!cur?.refresh) throw new SessionEnded('No refresh token');
  // Another tab already refreshed while this one waited for the lock.
  if (cur.refresh !== staleRefresh && cur.accessExp - Date.now() > REFRESH_EARLY_MS / 2) return cur;
  const res = await postToken({ grant_type: 'refresh_token', refresh_token: cur.refresh }); // no signal: throws, session kept
  if (res.status === 400 || res.status === 401) {
    if (readSession()?.refresh === cur.refresh) clearSession();
    throw new SessionEnded('Refresh refused');
  }
  if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => null)) as Problem | null); // rate limit or server trouble: try later
  const next = fromTokenResponse((await res.json()) as TokenResponse);
  writeSession(next);
  return next;
}

let inflight: Promise<Session> | null = null;
/** Single-flight refresh: one per tab, and one at a time across tabs where the browser has Web Locks. */
export function refreshSession(): Promise<Session> {
  const stale = readSession()?.refresh;
  const run = async (): Promise<Session> => (navigator.locks ? await navigator.locks.request('fieldline.session.refresh', () => runRefresh(stale)) : runRefresh(stale));
  inflight ??= run().finally(() => { inflight = null; });
  return inflight;
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh(): void {
  clearTimeout(refreshTimer);
  const s = readSession();
  if (!s?.refresh) return;
  const wait = Math.min(Math.max(s.accessExp - Date.now() - REFRESH_EARLY_MS, 5_000), 2 ** 31 - 1);
  refreshTimer = setTimeout(() => {
    const now = readSession();
    if (!now?.refresh || now.accessExp - Date.now() > REFRESH_EARLY_MS) return scheduleRefresh();
    refreshSession().catch((err: unknown) => {
      if (err instanceof SessionEnded) { handlers.onExpired('Your sign-in has ended. Sign in again.'); clearSession(); }
      else refreshTimer = setTimeout(scheduleRefresh, 60_000); // no signal: try again in a minute
    });
  }, wait);
}

// Another tab signed in, refreshed or signed out.
window.addEventListener('storage', (e) => {
  if (e.key === SESSION_KEY || e.key === LEGACY_TOKEN_KEY || e.key === null) { scheduleRefresh(); notify(true); }
});
scheduleRefresh();

/** What a page does when the API says the sign-in is no longer valid. AppShell sets this. */
export const handlers = { onExpired: (_message: string): void => {} };

/** Subscribe to sign-in, refresh and sign-out, in this tab or another. Returns an unsubscribe function. */
export function onSessionChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** The current access token, or null. It may have expired; the API client renews it. */
export const accessToken = (): string | null => readSession()?.access ?? null;

export interface LoginOptions { remember?: boolean; deviceLabel?: string }

/** Client ID and secret (what services use). People also get a refresh token, so the sign-in lasts (services just get an access token). */
export async function login(clientId: string, secret: string, { remember = true, deviceLabel }: LoginOptions = {}): Promise<void> {
  const res = await postToken({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret, issue_refresh: true, ...(deviceLabel ? { device_label: deviceLabel } : {}) });
  if (!res.ok) throw new Error('Client ID or secret is wrong, or the client is inactive.');
  writeSession(fromTokenResponse((await res.json()) as TokenResponse), remember);
}

/** Login name and password. People get a refresh token, so the sign-in lasts. */
export async function loginWithPassword(username: string, password: string, { remember = true, deviceLabel }: LoginOptions = {}): Promise<void> {
  const res = await postToken({ grant_type: 'password', username, password, ...(deviceLabel ? { device_label: deviceLabel } : {}) });
  const body = (await res.json().catch(() => null)) as TokenResponse | null;
  if (res.status === 429) throw new Error(body?.error_description ?? 'Too many attempts. Wait a few minutes and try again.');
  if (!res.ok || !body) throw new Error(body?.error_description ?? 'That login name or password is wrong. Check them, or ask your admin.');
  writeSession(fromTokenResponse(body), remember);
}

/** One-time sign-in code from an admin, e.g. K7QF-M2XR. */
export async function loginWithCode(code: string, { remember = true, deviceLabel }: LoginOptions = {}): Promise<void> {
  const res = await postToken({ grant_type: 'urn:fieldline:sign-in-code', code, ...(deviceLabel ? { device_label: deviceLabel } : {}) });
  const body = (await res.json().catch(() => null)) as TokenResponse | null;
  if (res.status === 429) throw new Error(body?.error_description ?? 'Too many attempts. Wait a few minutes and try again.');
  if (!res.ok || !body) throw new Error(body?.error_description ?? 'That code did not work. Check it, or ask your admin for a new one.');
  writeSession(fromTokenResponse(body), remember);
}

/** Sign out: ends this device's session on the server too (best effort), then forgets it. */
export async function logout(): Promise<void> {
  const s = readSession();
  clearSession();
  if (s?.refresh) {
    await fetch('/me/sessions/current', { method: 'DELETE', headers: { authorization: `Bearer ${s.access}` }, keepalive: true }).catch(() => {});
  }
}

/** The pieces a component needs. `session` is reactive; the rest are plain functions. */
export function useSession() {
  return { session, login, loginWithPassword, loginWithCode, logout, clear: clearSession, refresh: refreshSession };
}
