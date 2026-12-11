import { withTx, type Queryable } from '../db/pool.js';
import type { Principal } from '../auth/principal.js';
import { badRequest, conflict, forbidden } from '../lib/errors.js';
import type { Ctx } from '../jobs/service.js';
import { getCrew, updateAssignmentTx } from './service.js';

/**
 * Route ordering for one crew's day.
 *
 * Bookings already under way (en route, on site, completed) keep their place at the front. The bookings still
 * `scheduled` are reordered to cut travel. The order starts with nearest-neighbour from where the crew will be,
 * then 2-opt improves it. Bookings whose job has no location go last.
 * Distances are straight-line km (haversine). That is good enough to rank orders, but it is not a drive time.
 */

const PLANNERS = new Set(['admin', 'dispatcher', 'department_lead', 'service']);
const MAX_RANGE_MS = 2 * 86_400_000;

export interface RouteRange { from: string; to: string; startLat?: number; startLon?: number }

interface Stop {
  assignmentId: string;
  jobId: string;
  number: string;
  title: string;
  status: string;
  windowStart: string;
  windowEnd: string;
  version: number;
  lat: number | null;
  lon: number | null;
}

type Pt = { lat: number; lon: number };

export function haversineKm(a: Pt, b: Pt): number {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const located = (s: Stop): s is Stop & Pt => s.lat !== null && s.lon !== null;

/** Total km of visiting `stops` in order, starting from `start` when given. Unlocated stops are skipped. */
function pathKm(stops: Stop[], start: Pt | null): number {
  let km = 0;
  let prev: Pt | null = start;
  for (const s of stops) {
    if (!located(s)) continue;
    if (prev) km += haversineKm(prev, s);
    prev = s;
  }
  return km;
}

/** Nearest neighbour then 2-opt on an open path. With no start point, the first stop (by time) stays first. */
export function orderStops<T extends Pt>(stops: T[], start: Pt | null): T[] {
  if (stops.length < 2) return [...stops];
  const rest = [...stops];
  const order: T[] = [];
  let cur: Pt;
  if (start) cur = start;
  else { order.push(rest.shift()!); cur = order[0]!; }
  while (rest.length) {
    let best = 0;
    for (let i = 1; i < rest.length; i++) if (haversineKm(cur, rest[i]!) < haversineKm(cur, rest[best]!)) best = i;
    cur = rest.splice(best, 1)[0]!;
    order.push(cur as T);
  }
  // 2-opt: reverse a segment whenever that shortens the path. The first stop stays put when there was no start point.
  const fixedHead = start ? 0 : 1;
  const pts: Pt[] = start ? [start, ...order] : order;
  const off = start ? 1 : 0; // index shift between `order` and `pts`
  let improved = true;
  for (let pass = 0; improved && pass < 50; pass++) {
    improved = false;
    for (let i = fixedHead + off; i < pts.length - 1; i++) {
      for (let k = i + 1; k < pts.length; k++) {
        const a = pts[i - 1]!, b = pts[i]!, c = pts[k]!, d = pts[k + 1];
        const before = haversineKm(a, b) + (d ? haversineKm(c, d) : 0);
        const after = haversineKm(a, c) + (d ? haversineKm(b, d) : 0);
        if (after + 1e-9 < before) {
          pts.splice(i, k - i + 1, ...pts.slice(i, k + 1).reverse());
          improved = true;
        }
      }
    }
  }
  return pts.slice(off) as T[];
}

async function loadDay(q: Queryable, crewId: string, from: Date, to: Date): Promise<Stop[]> {
  const { rows } = await q.query(
    `SELECT a.id, a.job_id, a.status, a.window_start, a.window_end, a.version, j.number, j.title,
            ST_Y(ST_PointOnSurface(j.location)) AS lat, ST_X(ST_PointOnSurface(j.location)) AS lon
     FROM assignments a JOIN jobs j ON j.id = a.job_id
     WHERE a.crew_id = $1 AND a.status <> 'cancelled' AND a.window_start >= $2 AND a.window_start < $3
     ORDER BY a.window_start, a.id`,
    [crewId, from, to],
  );
  return rows.map((r) => ({
    assignmentId: r.id, jobId: r.job_id, number: r.number, title: r.title, status: r.status,
    windowStart: r.window_start.toISOString(), windowEnd: r.window_end.toISOString(), version: r.version,
    lat: r.lat === null ? null : Number(r.lat), lon: r.lon === null ? null : Number(r.lon),
  }));
}

function parseRange(r: RouteRange) {
  const from = new Date(r.from);
  const to = new Date(r.to);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw badRequest('invalid_range', 'from/to must be ISO date-times with from < to');
  if (to.getTime() - from.getTime() > MAX_RANGE_MS) throw badRequest('invalid_range', 'a route covers at most 48 hours (one working day)');
  return { from, to };
}

function plan(stops: Stop[], start: Pt | null) {
  const done = stops.filter((s) => s.status !== 'scheduled');
  const todo = stops.filter((s) => s.status === 'scheduled');
  const lastDone = [...done].reverse().find(located);
  const from: Pt | null = lastDone ?? start;
  const suggested = [...done, ...orderStops(todo.filter(located), from), ...todo.filter((s) => !located(s))];
  return { suggested, current: stops };
}

const view = (stops: Stop[], start: Pt | null) => {
  let prev: Pt | null = start;
  return stops.map((s, i) => {
    const legKm = located(s) && prev ? Math.round(haversineKm(prev, s) * 10) / 10 : null;
    if (located(s)) prev = s;
    return { position: i + 1, assignmentId: s.assignmentId, jobId: s.jobId, number: s.number, title: s.title, status: s.status,
      windowStart: s.windowStart, windowEnd: s.windowEnd, location: located(s) ? { lat: s.lat, lon: s.lon } : null, legKm };
  });
};

const round = (km: number) => Math.round(km * 10) / 10;

export async function suggestRoute(q: Queryable, p: Principal, crewId: string, r: RouteRange) {
  await getCrew(q, crewId, p);
  const { from, to } = parseRange(r);
  const start = r.startLat !== undefined && r.startLon !== undefined ? { lat: r.startLat, lon: r.startLon } : null;
  const stops = await loadDay(q, crewId, from, to);
  const { suggested, current } = plan(stops, start);
  const currentKm = round(pathKm(current, start));
  const suggestedKm = round(pathKm(suggested, start));
  return {
    crewId,
    from: from.toISOString(),
    to: to.toISOString(),
    distance: 'straight-line km between job locations',
    current: { km: currentKm, stops: view(current, start) },
    suggested: { km: suggestedKm, stops: view(suggested, start) },
    savedKm: round(Math.max(0, currentKm - suggestedKm)),
    changed: suggested.some((s, i) => s.assignmentId !== current[i]!.assignmentId),
    unlocated: stops.filter((s) => !located(s)).map((s) => s.jobId),
  };
}

/**
 * Re-times a crew's scheduled bookings for the day into `order`. Each booking keeps its length, and its new start is
 * never earlier than the time slot it lands in. Bookings that are under way do not move.
 */
export async function applyRoute(ctx: Ctx, crewId: string, r: RouteRange & { order: string[] }) {
  if (!PLANNERS.has(ctx.principal.role)) throw forbidden('only planners can reorder a crew\'s day');
  await getCrew(ctx.db, crewId, ctx.principal);
  const { from, to } = parseRange(r);
  const stops = await loadDay(ctx.db, crewId, from, to);
  const todo = stops.filter((s) => s.status === 'scheduled');
  const ids = new Set(todo.map((s) => s.assignmentId));
  if (r.order.length !== ids.size || r.order.some((id) => !ids.has(id)) || new Set(r.order).size !== r.order.length) {
    throw conflict('route_changed', "order must list exactly the crew's scheduled bookings for the day; the day changed, so ask for a fresh route", {
      scheduled: [...ids],
    });
  }
  const byId = new Map(todo.map((s) => [s.assignmentId, s]));
  const slots = todo.map((s) => new Date(s.windowStart).getTime()).sort((a, b) => a - b);
  // Start no earlier than the end of whatever is already under way that day.
  let prevEnd = Math.max(0, ...stops.filter((s) => s.status !== 'scheduled' && s.status !== 'completed').map((s) => new Date(s.windowEnd).getTime()));
  const moves: { stop: Stop; start: number; end: number }[] = [];
  r.order.forEach((id, i) => {
    const s = byId.get(id)!;
    const len = new Date(s.windowEnd).getTime() - new Date(s.windowStart).getTime();
    const start = Math.max(slots[i]!, prevEnd);
    moves.push({ stop: s, start, end: start + len });
    prevEnd = start + len;
  });
  // Move bookings in an order that never leaves two of them sharing a slot mid-way: the ones moving later go first.
  moves.sort((a, b) => (b.start - new Date(b.stop.windowStart).getTime()) - (a.start - new Date(a.stop.windowStart).getTime()));
  // All or nothing: if any booking changed meanwhile (412), none move and the dispatcher asks for a fresh route.
  const updated = await withTx(ctx.db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crew-day:${crewId}`]);
    const out = [];
    for (const m of moves) {
      if (m.start === new Date(m.stop.windowStart).getTime() && m.end === new Date(m.stop.windowEnd).getTime()) continue;
      out.push(await updateAssignmentTx(ctx, tx, m.stop.assignmentId,
        { windowStart: new Date(m.start).toISOString(), windowEnd: new Date(m.end).toISOString() }, m.stop.version));
    }
    return out;
  });
  return { moved: updated.length, route: await suggestRoute(ctx.db, ctx.principal, crewId, r) };
}
