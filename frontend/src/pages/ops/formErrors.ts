// Inline form errors for the Operations dialogs: our own checks before saving, and the API's validation problems
// turned into plain words next to the field they are about. Forms use `novalidate`, so the browser's bubbles never
// show; each input names its error with aria-describedby (see fieldAttrs).
import { reactive } from 'vue';
import { ApiError, describeError } from '@/shared/problem';

export type Errors = Record<string, string>;

/** Plain words for one API validation problem ("/port must be <= 65535" → "Port must be at most 65535"). */
export function plainProblem(message: string, label: string): string {
  let m: RegExpMatchArray | null;
  if ((m = message.match(/^must be >= (\S+)$/))) return `${label} must be at least ${m[1]}.`;
  if ((m = message.match(/^must be <= (\S+)$/))) return `${label} must be at most ${m[1]}.`;
  if ((m = message.match(/^must be > (\S+)$/))) return `${label} must be more than ${m[1]}.`;
  if ((m = message.match(/^must be < (\S+)$/))) return `${label} must be less than ${m[1]}.`;
  if (message === 'must NOT have fewer than 1 characters') return `${label} is required.`;
  if ((m = message.match(/^must NOT have fewer than (\d+) characters$/))) return `${label} needs at least ${m[1]} characters.`;
  if ((m = message.match(/^must NOT have more than (\d+) characters$/))) return `${label} can have at most ${m[1]} characters.`;
  if ((m = message.match(/^must NOT have fewer than (\d+) items$/))) return `${label}: pick at least ${m[1]}.`;
  if (/^must match format "email"$/.test(message)) return `${label} must be an email address, like name@example.com.`;
  if (/^must match format "uri"$/.test(message)) return `${label} must be a full address, like https://example.com/hook.`;
  if (/^must match pattern/.test(message)) return `${label} is not in the expected form.`;
  if (/^must be (integer|number)$/.test(message)) return `${label} must be a number.`;
  if (/^must be equal to one of the allowed values$/.test(message)) return `${label}: pick one of the choices.`;
  return `${label}: ${message.replace(/`/g, '')}.`;
}

/**
 * Splits an API error into messages per field (by the field's JSON pointer in `labels`, e.g. { '/port': 'Port' })
 * and one line for the rest. `custom` replaces the message for a field whatever the check was.
 */
export function apiErrors(err: unknown, labels: Record<string, string>, custom: Record<string, string> = {}): { fields: Errors; other: string } {
  const fields: Errors = {};
  const rest: string[] = [];
  const problems = err instanceof ApiError ? err.body?.details?.problems : undefined;
  if (err instanceof ApiError && err.body?.code === 'validation_failed' && problems?.length) {
    for (const p of problems) {
      if (typeof p === 'string') { rest.push(p); continue; }
      const req = p.message.match(/^must have required property '(.+)'$/);
      const path = req ? `${p.path === 'body' ? '' : p.path}/${req[1]}` : p.path;
      const field = labels[path] !== undefined ? path.slice(1) : null;
      if (field === null) { rest.push(plainProblem(p.message, path.replace(/^\//, '') || 'The request')); continue; }
      if (!fields[field]) fields[field] = custom[path] ?? (req ? `${labels[path]} is required.` : plainProblem(p.message, labels[path]!));
    }
    return { fields, other: rest.join(' ') };
  }
  return { fields, other: describeError(err) };
}

/** Errors for one form, with focus moved to the first field that has one. */
export function useErrors() {
  const errors = reactive<Errors>({});
  const state = reactive({ summary: '' });
  function set(next: Errors, other = '') {
    for (const k of Object.keys(errors)) delete errors[k];
    Object.assign(errors, Object.fromEntries(Object.entries(next).filter(([, v]) => v)));
    state.summary = other;
  }
  /** Focuses the first field (in page order) with an error; true when there was one. */
  function focusFirst(form: HTMLElement | null | undefined): boolean {
    const names = Object.keys(errors);
    if (!form || !names.length) return false;
    const el = [...form.querySelectorAll<HTMLElement>('[name]')].find((e) => names.includes(e.getAttribute('name') ?? ''));
    (el ?? form.querySelector<HTMLElement>('[aria-invalid="true"]'))?.focus();
    return !!el;
  }
  /**
   * Re-checks the field that was just left (a form's focusout). Fixing a field clears its error at once; a new error
   * waits a moment and is skipped when focus went to a button, so the text appearing under the field never moves a
   * button out from under a click (Save, Cancel).
   */
  function recheck(e: FocusEvent, check: () => Errors) {
    const name = (e.target as HTMLElement | null)?.getAttribute?.('name');
    if (!name) return;
    if (!check()[name]) { delete errors[name]; return; }
    if ((e.relatedTarget as HTMLElement | null)?.closest?.('button, menu')) return;
    setTimeout(() => {
      const msg = check()[name];
      if (msg) errors[name] = msg;
      else delete errors[name];
    }, 200);
  }
  return { errors, state, set, focusFirst, recheck };
}

/** aria wiring for a field: invalid state and the id of its error (or its hint when it has one). */
export function fieldAttrs(errors: Errors, uid: string, name: string, hint = false) {
  const invalid = !!errors[name];
  return {
    name,
    'aria-invalid': invalid ? 'true' : undefined,
    'aria-describedby': invalid ? `${uid}-${name}-err` : hint ? `${uid}-${name}-hint` : undefined,
  } as const;
}

export const URL_RE = /^https?:\/\/[^\s/]+\S*$/i;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A webhook or target destination: an http(s) URL, or mailto: with email addresses. */
export function checkDestination(raw: string): string {
  const u = raw.trim();
  if (!u) return 'Enter the receiver\'s URL, or mailto: followed by email addresses.';
  if (/^mailto:/i.test(u)) {
    const list = u.slice(7).split(/[,;]/).map((s) => decodeURIComponent(s.split('?')[0]!).trim()).filter(Boolean);
    if (!list.length) return 'Add at least one address after mailto:, like mailto:dispatch@example.com.';
    const bad = list.find((a) => !EMAIL_RE.test(a));
    return bad ? `"${bad}" is not an email address.` : '';
  }
  if (!URL_RE.test(u)) return 'Enter a full URL that starts with https:// (or http://), or mailto: followed by email addresses.';
  return '';
}

/** Key rule for integrations and action targets, in words. */
export const KEY_RULE = 'Lowercase letters, digits, - and _, starting with a letter (for example billing or crm-prod).';
export function checkKey(raw: string): string {
  const k = raw.trim();
  if (!k) return 'Enter a key.';
  if (!/^[a-z]/.test(k)) return 'Start the key with a lowercase letter.';
  if (!/^[a-z][a-z0-9_-]*$/.test(k)) return 'Use only lowercase letters, digits, - and _ (no spaces or capitals).';
  return '';
}

/** A key made from a name: "CRM production" → "crm-production". */
export function keyFromName(name: string, taken: string[] = []): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 40);
  if (!base) return '';
  let k = base;
  for (let n = 2; taken.includes(k); n += 1) k = `${base}-${n}`;
  return k;
}
