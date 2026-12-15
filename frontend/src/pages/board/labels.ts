// Display names for job types and departments. Cards and the drawer carry only the keys ("ftth_build", "noc"), so the
// board loads the names once and falls back to a tidied key until they arrive (or for a key that has none).
import { reactive } from 'vue';
import { api } from '@/shared/api';
import { cap, humanize } from '@/shared/format';

const typeNames = reactive(new Map<string, string>());
const deptNames = reactive(new Map<string, string>());
let loading: Promise<void> | null = null;

/** Loads the names; safe to call more than once. A failure leaves the tidied keys in place. */
export function loadLabels(): Promise<void> {
  loading ??= Promise.all([
    api.get('/job-types').then((r) => { for (const t of r.data.items) typeNames.set(t.key, t.name); }).catch(() => {}),
    api.get('/departments').then((r) => { for (const d of r.data.items) deptNames.set(d.key, d.name); }).catch(() => {}),
  ]).then(() => {});
  return loading;
}

const tidy = (key: string) => cap(humanize(key));
export const typeLabel = (key: string | null | undefined): string => (key ? typeNames.get(key) ?? tidy(key) : '');
export const deptLabel = (key: string | null | undefined): string => (key ? deptNames.get(key) ?? tidy(key) : '');
