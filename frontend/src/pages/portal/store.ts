// What the field app page-wide knows: who I am, my crews, my bookings, the open jobs, alerts, and which job is open.
// Reads go through the phone's cache (offline.ts), so everything here also works with no signal.
import { reactive, shallowRef } from 'vue';
import { api, type Answer } from '@/shared/api';
import type { Me } from '@/shared/app';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import * as offline from './offline';
import type { Alerts, Booking, Crew, UsageCode, Work, WorkJob } from './types';
import { dayStart, fmtTime } from './util';

export type UsageList = Answer<'/usage', 'get'>['items'];

export const POLL_MS = 60_000;

export const state = reactive({
  me: null as Me | null,
  jobs: [] as WorkJob[], // every job on this page: my bookings' jobs and other open jobs
  openJobs: [] as WorkJob[], // open jobs for me that my crews are not booked on
  bookings: [] as Booking[], // my crews' bookings, yesterday .. +8 days
  codes: [] as UsageCode[],
  departments: [] as { key: string; name: string }[], // for department names on other departments' checklist rows
  crews: [] as Crew[], // every crew I can see (for crew names on bookings)
  myCrews: [] as Work['crews'], // from /me/work: crews I belong to (all my company's crews for a contractor who is on none)
  alerts: { unread: 0, items: [] } as Alerts,
  usage: [] as UsageList,
  usageStatus: 'submitted,rejected',
  rejectedCount: 0,
  selectedJobId: null as string | null,
  filter: '',
  stageFilter: '',
  updatedAt: 0,
  lastSync: offline.status().lastSync,
  stale: false, // true while showing what this phone cached because there is no signal
  /** Shown in the top bar: my crews, or a contractor's company. */
  crewNote: '',
});

/** The open job's panel registers itself here, so any part of the page can open or refresh a job. */
export interface DetailApi {
  load: (jobId: string, opts: { quiet?: boolean; usageId?: string }) => Promise<void>;
  cancel: () => void;
  dirty: () => boolean;
}
export const detail = shallowRef<DetailApi | null>(null);

// ---------------------------------------------------------------------------
// Requests (the same cache keys as before, so a job opens with no signal)
// ---------------------------------------------------------------------------

export const reqJob = (id: string) => offline.cachedGet(`job:${id}`, () => api.get('/jobs/{id}', { path: { id }, query: { include: 'transitions,holds,tasks' } }));
export const reqDeps = (id: string) => offline.cachedGet(`job:${id}:deps`, () => api.get('/jobs/{id}/dependencies', { path: { id } }));
export const reqAssignments = (id: string) => offline.cachedGet(`job:${id}:asg`, () => api.get('/jobs/{id}/assignments', { path: { id } }));
export const reqUsage = (id: string) => offline.cachedGet(`job:${id}:usage`, () => api.get('/jobs/{id}/usage', { path: { id } }));
export const reqAttachments = (id: string) => offline.cachedGet(`job:${id}:atts`, () => api.get('/jobs/{id}/attachments', { path: { id } }));
export const reqForms = (id: string) => offline.cachedGet(`job:${id}:forms`, () => api.get('/jobs/{id}/forms', { path: { id } }));
export const reqHistory = (id: string) => offline.cachedGet(`job:${id}:history`, () => api.get('/jobs/{id}/history', { path: { id }, query: { limit: 500 } }));
export const reqTemplates = (jobType: string) => offline.cachedGet(`templates:${jobType}`, () => api.get('/form-templates', { query: { jobType } }));
export const reqJobType = (jobType: string) => offline.cachedGet(`jobtype:${jobType}`, () => api.get('/job-types/{key}', { path: { key: jobType } }));

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

/** Booking statuses tapped while offline show straight away, before the server has them. */
export function withQueuedStatus<T extends { id: string; status: string }>(bookings: T[]): (T & { queued?: boolean })[] {
  const queued = new Map(offline.pending().filter((c) => c.type === 'updateAssignment').map((c) => [c.assignmentId, c.payload?.status as string]));
  return bookings.map((b) => (queued.has(b.id) ? { ...b, status: queued.get(b.id) as string, queued: true } : b));
}

export async function loadLists(): Promise<void> {
  // The server works out "my" work: my crews, their bookings (with the full job and SLA clock) and other open jobs for me.
  const query = { from: dayStart(-1).toISOString(), to: dayStart(9).toISOString() };
  const [work, crews, depts] = await Promise.all([
    offline.cachedGet('work', () => api.get('/me/work', { query })),
    offline.cachedGet('crews', () => api.get('/crews', { query: { active: true } })),
    offline.cachedGet('departments', () => api.get('/departments')).catch(() => null), // names are a nicety: never block the page
  ]);
  if (depts) state.departments = depts.data.items;
  state.stale = work.stale;
  state.crews = crews.data.items;
  state.myCrews = work.data.crews;
  state.bookings = withQueuedStatus(work.data.bookings);
  state.openJobs = work.data.openJobs;
  const byId = new Map<string, WorkJob>([...state.bookings.map((b) => [b.job.id, b.job] as const), ...state.openJobs.map((j) => [j.id, j] as const)]);
  state.jobs = [...byId.values()];
  await loadUsageList();
  state.updatedAt = work.at;
  if (!state.stale) void prefetchSoon();
}

/** A department's name ("Network Operations Center"), or a readable form of its key. */
export const departmentName = (key: string): string => state.departments.find((d) => d.key === key)?.name ?? key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

export const updatedText = (): string =>
  (state.stale ? 'No signal · showing ' : 'Updated ') + (state.updatedAt ? fmtTime(new Date(state.updatedAt).toISOString()) : '');

export async function loadUsageList(): Promise<void> {
  const status = state.usageStatus;
  const [list, rejected] = await Promise.all([
    offline.cachedGet(`/usage?status=${status}&order=newest&limit=200`, () => api.get('/usage', { query: { status: status as 'rejected', order: 'newest', limit: 200 } })),
    offline.cachedGet('/usage?status=rejected&submittedBy=me&limit=200', () => api.get('/usage', { query: { status: 'rejected', submittedBy: 'me', limit: 200 } })),
  ]);
  state.rejectedCount = rejected.data.items.length;
  state.usage = list.data.items;
}

let lastPrefetch = 0;
/**
 * With signal, save today's and tomorrow's booked jobs on the phone (at most every 10 minutes), so they open in a
 * dead zone even if the tech never opened them. Quietly stops at the first network error.
 */
async function prefetchSoon(): Promise<void> {
  if (Date.now() - lastPrefetch < 10 * 60_000) return;
  lastPrefetch = Date.now();
  const until = dayStart(2).getTime();
  const jobs = state.bookings.filter((b) => b.status !== 'cancelled' && b.status !== 'completed' && Date.parse(b.windowStart) < until)
    .map((b) => b.job).filter((j, i, a) => a.findIndex((x) => x.id === j.id) === i).slice(0, 15);
  const seenTypes = new Set<string>();
  try {
    for (const j of jobs) {
      const reqs = [reqJob(j.id), reqDeps(j.id), reqAssignments(j.id), reqUsage(j.id), reqAttachments(j.id), reqForms(j.id), reqHistory(j.id)];
      if (!seenTypes.has(j.jobType)) { seenTypes.add(j.jobType); reqs.push(reqTemplates(j.jobType) as never, reqJobType(j.jobType) as never); }
      await Promise.all(reqs.map((r) => r.catch((err: { offline?: boolean }) => { if (err.offline) throw err; })));
    }
  } catch { /* lost signal part-way: what was saved stays saved */ }
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export async function loadAlerts(): Promise<void> {
  try {
    state.alerts = (await offline.cachedGet('alerts', () => api.get('/me/notifications', { query: { limit: 30 } }))).data;
  } catch { /* alerts are a nicety: never block the page on them */ }
}

export async function markRead(body: { ids: string[] } | { all: true }): Promise<void> {
  try {
    await api.post('/me/notifications/read', { body });
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await loadAlerts();
}

// ---------------------------------------------------------------------------
// The open job (the URL hash is #job=<id>)
// ---------------------------------------------------------------------------

export const hashJob = (): string | null => new URLSearchParams(location.hash.slice(1)).get('job');

function setHash(jobId: string | null): void {
  history.replaceState(null, '', jobId ? `#job=${encodeURIComponent(jobId)}` : location.pathname + location.search);
}

/** opts.quiet: refresh in place (no Loading flash, keep scroll, keep old content on error). opts.usageId: scroll to and highlight that T&M entry. */
export async function openJob(jobId: string, opts: { quiet?: boolean; usageId?: string } = {}): Promise<void> {
  const quiet = !!opts.quiet && jobId === state.selectedJobId;
  state.selectedJobId = jobId;
  setHash(jobId);
  await detail.value?.load(jobId, { ...opts, quiet });
}

export function closeJob(): void {
  detail.value?.cancel();
  state.selectedJobId = null;
  setHash(null);
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

export const refreshing = shallowRef(false);

/** Reload the lists, alerts and (when nothing is half-typed) the open job. Quiet = background poll: skip when hidden, never toast. */
export async function refresh({ quiet = false } = {}): Promise<void> {
  if (!state.me) return;
  if (quiet && (document.hidden || document.querySelector('dialog[open]'))) return;
  refreshing.value = true;
  try {
    await offline.flush();
    await Promise.all([loadLists(), loadAlerts()]);
    if (state.selectedJobId) {
      if (detail.value?.dirty()) { if (!quiet) toast('Lists refreshed. The open job was left alone because you have unsaved input.', 'warn'); }
      else await openJob(state.selectedJobId, { quiet: true });
    }
    if (!quiet) toast(state.stale ? 'No signal. Showing what this phone saved.' : 'Refreshed', state.stale ? 'warn' : '');
  } catch (err) {
    if (!quiet) toast(describeError(err), 'err');
  } finally {
    refreshing.value = false;
  }
}

// ---------------------------------------------------------------------------
// Derived lists
// ---------------------------------------------------------------------------

export function todaysBookings(): Booking[] {
  const start = dayStart(0).getTime();
  const end = dayStart(1).getTime();
  return state.bookings.filter((b) => new Date(b.windowStart).getTime() < end && new Date(b.windowEnd).getTime() > start);
}

export function upcomingBookings(): Booking[] {
  const from = dayStart(1).getTime();
  const to = dayStart(8).getTime();
  return state.bookings.filter((b) => { const t = new Date(b.windowStart).getTime(); return t >= from && t < to; });
}

/** Today's stops in order (bookings are in time order, which is the route order once dispatch applies one). */
export function todayStops(mine: Booking[] = todaysBookings()): { booking: Booking; job: WorkJob; n: number; next: boolean }[] {
  const live = mine.filter((b) => b.status !== 'cancelled');
  const next = live.find((b) => b.status !== 'completed');
  return live.map((b, i) => ({ booking: b, job: b.job, n: i + 1, next: b === next }));
}

/** The alerts panel under the bell. */
export const alertsOpen = shallowRef(false);
