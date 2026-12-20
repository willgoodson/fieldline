// Checks for the Operations forms (destinations, keys). The generic inline-error helpers live in shared/formErrors.ts
// and are re-exported here so the Operations dialogs import from one place.
export { apiErrors, fieldAttrs, plainProblem, useErrors, type Errors } from '@/shared/formErrors';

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
