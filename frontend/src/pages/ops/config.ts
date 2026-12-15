/** Parses a JSON object typed into a config box; empty means {}. */
export function parseConfig(text: string, what = 'Config'): Record<string, unknown> {
  if (!text.trim()) return {};
  let v: unknown;
  try { v = JSON.parse(text); } catch (err) { throw new Error(`${what}: not valid JSON (${(err as Error).message})`); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what}: must be a JSON object, like {"key": "value"}`);
  return v as Record<string, unknown>;
}

export const KEY_PATTERN = /^[a-z][a-z0-9_-]*$/;
export const KEY_ERROR = 'Key: start with a letter; use only a–z, 0–9, - and _.';

/** JSON is shown indented; anything else as it is. */
export function pretty(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
