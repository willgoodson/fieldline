import { monotonicFactory } from 'ulid';

const next = monotonicFactory();

/** Prefixed, time-sortable identifier, e.g. `job_01jf...`. */
export function newId(prefix: string): string {
  return `${prefix}_${next().toLowerCase()}`;
}
