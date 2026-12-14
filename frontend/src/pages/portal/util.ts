// Small helpers for the field app.
import { addressText, humanize } from '@/shared/format';
import type { WorkJob } from './types';

export { addressText };

/** The phone's own calendar date (not UTC: in the evening UTC is already tomorrow). */
export const today = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
export const fmtTime = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const dayStart = (offsetDays = 0): Date => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + offsetDays); return d; };
export const isMobile = (): boolean => matchMedia('(max-width: 900px)').matches;

/** "Due in 3 h" / "Overdue 2 h" from job.stage.slaDueAt, or null when there is no clock running. */
export function slaHint(job: { stage?: { slaDueAt: string | null } | string }): { text: string; cls: string } | null {
  const due = typeof job?.stage === 'object' ? job.stage?.slaDueAt : null;
  if (!due) return null;
  const ms = new Date(due).getTime() - Date.now();
  const mins = Math.round(Math.abs(ms) / 60_000);
  const span = mins < 60 ? `${mins} min` : mins < 2880 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} d`;
  const cls = ms < 0 ? 'sla sla-over' : ms < 2 * 3_600_000 ? 'sla sla-soon' : 'sla';
  return { text: ms < 0 ? `Overdue ${span}` : `Due in ${span}`, cls };
}

export const stageName = (job: { stage: { name: string } | string }): string => (typeof job.stage === 'string' ? humanize(job.stage) : job.stage.name);

/** Not started / in progress / waiting on review, from the stage category (and review-ish stage names). */
export function stageGroup(job: WorkJob): 'not_started' | 'in_progress' | 'review' {
  const st = job.stage;
  if (typeof st !== 'object') return 'in_progress';
  if (/review|approv/i.test(`${st.key} ${st.name}`)) return 'review';
  return st.category === 'open' ? 'not_started' : 'in_progress';
}

/** First coordinate of a GeoJSON Point / LineString / Polygon (as [lon, lat]), or null. */
export function firstCoordinate(geo: { coordinates?: unknown } | null | undefined): [number, number] | null {
  let c = geo?.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  return Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? [c[0] as number, c[1] as number] : null;
}

/** Driving directions to a job in the phone's maps app (Google Maps URLs open the app on Android and iOS). */
export function directionsUrl(job: { location: { [key: string]: unknown } | null; address: { [key: string]: unknown } | null }): string | null {
  const c = firstCoordinate(job.location);
  const dest = c ? `${c[1]},${c[0]}` : addressText(job.address);
  return dest ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving` : null;
}
