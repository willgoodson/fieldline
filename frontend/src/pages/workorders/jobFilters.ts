// The job list's filters: the form, the page URL (?q=...&priority=...) and the API query are three views of one value.
// Only non-default values are kept in the URL, so a link to the plain list stays short.
import type { Query } from '@/shared/api';

export const CATEGORIES = ['open', 'active', 'done', 'cancelled'] as const;
export const DEFAULT_CATEGORY = 'open,active';
export const SELECT_KEYS = ['jobType', 'department', 'stage', 'priority', 'onHold', 'sla', 'booked', 'crewId', 'createdFrom', 'createdTo'] as const;
type SelectKey = (typeof SELECT_KEYS)[number];

export interface Filters extends Record<SelectKey, string> {
  q: string;
  sort: string;
  order: string;
  /** Status boxes that are ticked; empty means all. */
  category: string[];
  /** Hours, for sla = "due". */
  within: string;
}

export const defaultFilters = (): Filters => ({
  q: '', sort: 'updated', order: '', category: DEFAULT_CATEGORY.split(','), within: '24',
  jobType: '', department: '', stage: '', priority: '', onHold: '', sla: '', booked: '', crewId: '', createdFrom: '', createdTo: '',
});

/** The filters in a URL query string ("?q=..."). */
export function parseSearch(search: string): Filters {
  const p = new URLSearchParams(search);
  const get = (k: string) => p.get(k) ?? '';
  const cat = get('category') || DEFAULT_CATEGORY;
  const f = defaultFilters();
  f.q = get('q');
  f.sort = get('sort') || 'updated';
  f.order = get('order');
  f.category = cat === 'all' ? [] : cat.split(',');
  for (const k of SELECT_KEYS) f[k] = get(k);
  f.within = get('within') || '24';
  return f;
}

/** The URL query string for the filters: "" when everything is at its default, else "?...". */
export function toSearch(f: Filters): string {
  const p = new URLSearchParams();
  const set = (k: string, v: string) => { if (v !== '') p.set(k, v); };
  set('q', f.q.trim());
  if (f.sort !== 'updated') set('sort', f.sort);
  set('order', f.order);
  const cats = CATEGORIES.filter((c) => f.category.includes(c)).join(',');
  if (cats !== DEFAULT_CATEGORY) set('category', cats || 'all');
  for (const k of SELECT_KEYS) set(k, f[k]);
  if (f.sla === 'due' && f.within && f.within !== '24') set('within', f.within);
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** Local midnight of a yyyy-mm-dd date (plus days), as an instant. */
const localMidnightIso = (ymd: string, addDays = 0): string => {
  const [y = 0, m = 1, d = 1] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d + addDays).toISOString();
};

export type JobsQuery = NonNullable<Query<'/jobs'>>;

/** The API query for these filters. */
export function toQuery(f: Filters, extra: Partial<JobsQuery> = {}): JobsQuery {
  const q: JobsQuery = {};
  if (f.q) q.q = f.q;
  q.sort = f.sort as JobsQuery['sort'];
  if (f.order) q.order = f.order as JobsQuery['order'];
  if (f.category.length) q.category = CATEGORIES.filter((c) => f.category.includes(c)).join(',');
  if (f.jobType) q.jobType = f.jobType;
  if (f.department) q.department = f.department;
  if (f.stage) q.stage = f.stage;
  if (f.priority) q.priority = f.priority;
  if (f.onHold) q.onHold = f.onHold === 'true';
  if (f.crewId) q.crewId = f.crewId;
  if (f.booked) q.hasAssignment = f.booked === 'true';
  if (f.sla === 'overdue') q.overdue = true;
  if (f.sla === 'due') q.slaDueBefore = new Date(Date.now() + Number(f.within || 24) * 3_600_000).toISOString();
  if (f.createdFrom) q.createdAfter = localMidnightIso(f.createdFrom);
  if (f.createdTo) q.createdBefore = localMidnightIso(f.createdTo, 1);
  q.include = 'nextBooking';
  return { ...q, ...extra };
}
