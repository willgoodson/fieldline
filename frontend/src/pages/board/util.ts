// Dates, SLA and map helpers for the dispatch board.
import type { Answer } from '@/shared/api';

export const DAY = 86_400_000;

/** The job summary on a card: a queue job, or the job inside a schedule item (the contract leaves that one open). */
export interface CardJob {
  id: string; number: string; title: string; priority: string;
  stage: string | { name: string; slaDueAt?: string | null; department?: string | null };
  onHold?: boolean; openHoldTypes?: string[]; jobType?: string;
  /** The department the job is with (schedule items carry it here; queue jobs on their stage). */
  department?: string | null;
  location?: { coordinates?: unknown } | null;
}
export type ScheduleItem = Omit<Answer<'/schedule', 'get'>['items'][number], 'job' | 'crew'> & { job: CardJob; crew: { name: string } };
export type QueueJob = Answer<'/jobs', 'get'>['items'][number] & CardJob;
export type CrewRow = Answer<'/crews', 'get'>['items'][number];
export type Assignment = Answer<'/jobs/{id}/assignments', 'get'>['items'][number];
export type FullJob = Answer<'/jobs/{id}', 'get'>;
export type UsageEntry = Answer<'/usage', 'get'>['items'][number];

export function startOfWeek(d: Date): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (x.getDay() + 6) % 7; // Monday = 0
  return new Date(x.getTime() - dow * DAY);
}
export const addDays = (d: Date, n: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
export const ymd = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const sameDay = (a: Date, b: Date): boolean => ymd(a) === ymd(b);
export const fmtTime = (d: Date): string => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(/\s?([AP])M/i, (_, x: string) => x.toLowerCase());
export const fmtDay = (d: Date): string => d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });

export interface SlaInfo { due: string; mins: number; text: string; cls: '' | 'soon' | 'overdue' }

export function slaInfo(job: { stage: string | { slaDueAt?: string | null } }): SlaInfo | null {
  const due = job.stage && typeof job.stage === 'object' ? job.stage.slaDueAt : null;
  if (!due) return null;
  const mins = Math.round((new Date(due).getTime() - Date.now()) / 60_000);
  const abs = Math.abs(mins);
  const span = abs >= 2880 ? `${Math.round(abs / 1440)} d` : abs >= 60 ? `${Math.round(abs / 60)} h` : `${abs} min`;
  if (mins < 0) return { due, mins, text: `overdue ${span}`, cls: 'overdue' };
  return { due, mins, text: `${span} left`, cls: mins < 120 ? 'soon' : '' };
}

const PRIO_RANK: Record<string, number> = { emergency: 0, high: 1, normal: 2, low: 3 };
export function byUrgency(a: CardJob, b: CardJob): number {
  const sa = slaInfo(a), sb = slaInfo(b);
  const oa = sa && sa.mins < 0 ? 0 : 1, ob = sb && sb.mins < 0 ? 0 : 1;
  if (oa !== ob) return oa - ob;
  const pa = PRIO_RANK[a.priority] ?? 2, pb = PRIO_RANK[b.priority] ?? 2;
  if (pa !== pb) return pa - pb;
  const da = sa ? new Date(sa.due).getTime() : Infinity, db = sb ? new Date(sb.due).getTime() : Infinity;
  return da - db;
}

/** Centre of a GeoJSON geometry as [lat, lon], or null. */
export function centroid(geom: { coordinates?: unknown } | null | undefined): [number, number] | null {
  if (!geom?.coordinates) return null;
  const flat: number[][] = [];
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === 'number') flat.push(c as number[]);
    else if (Array.isArray(c)) c.forEach(walk);
  };
  walk(geom.coordinates);
  if (!flat.length) return null;
  const lon = flat.reduce((s, p) => s + p[0]!, 0) / flat.length;
  const lat = flat.reduce((s, p) => s + p[1]!, 0) / flat.length;
  return [lat, lon];
}

export const cssVar = (n: string): string => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

/** The stage's department, when the card carries it. */
export const stageDept = (job: CardJob): string | null => (typeof job.stage === 'object' ? job.stage.department ?? null : null) ?? job.department ?? null;

/** A workflow step that abandons the job (Cancel, false alarm): shown quietly, never as the main action. */
export const isCancelStep = (t: { key: string; to?: string }): boolean => /cancel|void|abandon/i.test(`${t.key} ${t.to ?? ''}`);

/** Saved board preferences (per browser). */
export function pref(key: string, fallback: string): string {
  try { return localStorage.getItem(`fieldline.board.${key}`) ?? fallback; } catch { return fallback; }
}
export function savePref(key: string, value: string): void {
  try { localStorage.setItem(`fieldline.board.${key}`, value); } catch { /* private mode */ }
}

export const REVIEWERS = ['admin', 'dispatcher', 'department_lead'];

/** Minutes past midnight as "HH:MM". */
const hhmm = (mins: number): string => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
/** The working day the board suggests starts in. */
export const DAY_START = 8 * 60, DAY_END = 18 * 60;

/**
 * The first sensible start on a day: `after` (minutes past midnight) or 8:00, never in the past when the day is today
 * (rounded up to the next half hour). Null when nothing is left of the working day.
 */
export function sensibleStart(day: Date, after = DAY_START, now = new Date()): string | null {
  let m = Math.max(DAY_START, after);
  if (sameDay(day, now)) m = Math.max(m, Math.ceil((now.getHours() * 60 + now.getMinutes() + 1) / 30) * 30);
  return m >= DAY_END ? null : hhmm(m);
}

/** A work date ("2026-12-15") in the board's day format ("Tue, Dec 15"). */
export const fmtWorkDate = (s: string): string => {
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  return y && m && d ? fmtDay(new Date(y, m - 1, d)) : s;
};
