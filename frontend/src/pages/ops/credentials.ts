// Secret credentials of a webhook or action target (its `auth`): what the form holds, what it sends and how it is
// checked. Saved credentials are write-only: the API only says they are set, their header and the last 4 characters.
import { reactive } from 'vue';
import type { Answer, Body } from '@/shared/api';
import type { Errors } from './formErrors';

export type AuthView = NonNullable<Answer<'/webhooks', 'get'>['items'][number]['auth']>;
export type AuthInput = NonNullable<Body<'/webhooks', 'post'>['auth']>;
export type AuthType = AuthInput['type'];
export type PresetCredential = NonNullable<Answer<'/webhooks/presets', 'get'>['items'][number]['credentials']>;

export const AUTH_KINDS: { type: AuthType; label: string }[] = [
  { type: 'bearer', label: 'Bearer token' },
  { type: 'basic', label: 'User name and password (HTTP Basic)' },
  { type: 'header', label: 'API key in a header' },
  { type: 'secret', label: 'Secret the template uses as {{ secret }}' },
];

export interface CredState {
  /** The section is shown (always when saved credentials exist or the preset needs them). */
  open: boolean;
  /** Typing new values over saved ones. */
  replacing: boolean;
  /** Saved credentials will be removed on save. */
  remove: boolean;
  type: AuthType;
  token: string;
  username: string;
  password: string;
  name: string;
  prefix: string;
  value: string;
}

export function useCredentials() {
  return reactive<CredState>({ open: false, replacing: false, remove: false, type: 'bearer', token: '', username: '', password: '', name: '', prefix: '', value: '' });
}

/** Starts the fields for a preset: its type, and the header it fixes. */
export function applyPreset(s: CredState, need: PresetCredential | null) {
  Object.assign(s, { token: '', username: '', password: '', value: '', remove: false });
  s.open = !!need?.required;
  if (need) Object.assign(s, { type: need.type, name: need.name, prefix: need.prefix });
}

/** True while the form holds new values to send (not the saved ones). */
export function editing(s: CredState, saved: AuthView | null): boolean {
  return saved ? s.replacing : s.open;
}

/** The `auth` member to send: undefined keeps what is saved, null removes it. */
export function authBody(s: CredState, saved: AuthView | null, url: string): AuthInput | null | undefined {
  if (/^mailto:/i.test(url.trim())) return saved ? null : undefined;
  if (saved && s.remove) return null;
  if (!editing(s, saved)) return undefined;
  switch (s.type) {
    case 'bearer': return { type: 'bearer', token: s.token };
    case 'basic': return { type: 'basic', username: s.username.trim(), password: s.password };
    case 'header': return { type: 'header', name: s.name.trim(), prefix: s.prefix.trim(), value: s.value };
    default: return { type: 'secret', value: s.value };
  }
}

const last4 = (v: string) => (v.length >= 12 ? v.slice(-4) : null);

/** The credential's shape for a preview: its header shows masked. */
export function authPreview(s: CredState, saved: AuthView | null, url: string): AuthView | null {
  const b = authBody(s, saved, url);
  if (b === undefined) return saved;
  if (b === null) return null;
  const v: AuthView = { type: b.type, name: null, prefix: null, last4: null, usernameLast4: null };
  if (b.type === 'bearer') Object.assign(v, { name: 'Authorization', prefix: 'Bearer', last4: last4(b.token ?? '') });
  else if (b.type === 'basic') Object.assign(v, { name: 'Authorization', prefix: 'Basic', last4: last4(b.password ?? '') });
  else if (b.type === 'header') Object.assign(v, { name: b.name || null, prefix: b.prefix || null, last4: last4(b.value ?? '') });
  else v.last4 = last4(b.value ?? '');
  return v;
}

/** Labels for the fields, from the preset when it names them. */
export function labels(s: CredState, need: PresetCredential | null) {
  const fixed = need && need.type === s.type ? need : null;
  return {
    token: fixed?.label || 'Token',
    username: fixed?.usernameLabel || 'User name',
    password: fixed?.label || 'Password',
    value: fixed?.label || (s.type === 'secret' ? 'Secret' : 'Key'),
  };
}

const HEADER_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Inline errors for the credential fields (named authToken, authUsername, …). */
export function checkCredentials(s: CredState, saved: AuthView | null, need: PresetCredential | null, url: string): Errors {
  if (/^mailto:/i.test(url.trim()) || !editing(s, saved)) return {};
  const l = labels(s, need);
  // "API key" and "Account SID" keep their capitals; "Token" reads as "the token".
  const enter = (label: string) => `Enter the ${/^[A-Z][A-Z]/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1)}.`;
  const out: Errors = {};
  if (s.type === 'bearer' && !s.token) out.authToken = enter(l.token);
  if (s.type === 'basic') {
    if (!s.username.trim()) out.authUsername = enter(l.username);
    else if (s.username.includes(':')) out.authUsername = 'A user name for HTTP Basic cannot contain a colon (:).';
    if (!s.password) out.authPassword = enter(l.password);
  }
  if (s.type === 'header') {
    if (!s.name.trim()) out.authName = 'Enter the header name, such as X-Api-Key or Authorization.';
    else if (!HEADER_RE.test(s.name.trim())) out.authName = 'A header name has letters, digits and - only (no spaces or colons), like X-Api-Key.';
    if (/\s/.test(s.prefix.trim())) out.authPrefix = 'The prefix is one word, like GenieKey or Token.';
  }
  if ((s.type === 'header' || s.type === 'secret') && !s.value) out.authValue = enter(l.value);
  return out;
}

/** A template that puts a credential in its plain-text headers: say where it belongs instead. */
export function credentialHeaderError(config: Record<string, unknown>): string {
  const h = config.headers;
  if (!h || typeof h !== 'object') return '';
  const k = Object.keys(h).find((x) => /^(proxy-)?authorization$/i.test(x));
  return k ? `Remove the ${k} header from the template and add it under Credentials, where it is stored encrypted.` : '';
}

/** "Bearer token", "GenieKey in Authorization"…: what a saved credential is. */
export function describeAuth(a: AuthView): string {
  if (a.type === 'bearer') return 'Bearer token';
  if (a.type === 'basic') return 'User name and password';
  if (a.type === 'secret') return 'Secret for the template';
  return a.prefix ? `${a.prefix} key in ${a.name}` : `${a.name} header`;
}

/** Starts the fields from saved credentials, so Replace keeps their kind and header. */
export function fromSaved(s: CredState, saved: AuthView | null) {
  if (!saved) return;
  Object.assign(s, { type: saved.type, name: saved.name ?? '', prefix: saved.prefix ?? '' });
  if (saved.type !== 'header') Object.assign(s, { name: '', prefix: '' });
}
