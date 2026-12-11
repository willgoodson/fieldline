import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { haversineKm, orderStops } from '../src/scheduling/route.js';

// Jobs along an east-west street, 0.01° of longitude apart (about 1 km at Austin's latitude).
const lonAt = (i: number) => -97.74 + i * 0.01;

describe('route ordering: pure', () => {
  it('orders an out-of-sequence street from the first stop', () => {
    const stops = [0, 3, 1, 4, 2].map((i) => ({ id: i, lat: 30.27, lon: lonAt(i) }));
    expect(orderStops(stops, null).map((s) => s.id)).toEqual([0, 1, 2, 3, 4]);
  });

  it('starts from a depot when given one', () => {
    const stops = [0, 1, 2].map((i) => ({ id: i, lat: 30.27, lon: lonAt(i) }));
    expect(orderStops(stops, { lat: 30.27, lon: lonAt(3) }).map((s) => s.id)).toEqual([2, 1, 0]);
  });

  it('measures distance in km', () => {
    expect(haversineKm({ lat: 30.27, lon: lonAt(0) }, { lat: 30.27, lon: lonAt(1) })).toBeCloseTo(0.96, 1);
  });
});

describe('GET /crews/:id/route and POST /crews/:id/route/apply', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, tech: Caller;
  let crew: string;
  const day = new Date(Date.now() + 3 * 86_400_000);
  day.setUTCHours(0, 0, 0, 0);
  const at = (h: number) => new Date(day.getTime() + h * 3_600_000).toISOString();
  const range = { from: at(0), to: at(24) };
  const qs = `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
  const booked: Record<number, { job: string; assignment: string }> = {};

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    const scopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    dispatcher = await caller(env, 'dispatcher', { scopes, name: 'dispatch' });
    tech = await caller(env, 'technician', { scopes, departments: ['field_ops'], name: 'route-tech' });
    crew = await makeCrew(env, admin, 'route-crew', await orgId(env.db, 'utility', 'internal'), [tech.clientId]);
    // Booked in time order 0, 3, 1, 4, 2 along the street: lots of back and forth. Plus one job with no location.
    const plan: [number | null, number][] = [[0, 8], [3, 9], [1, 10], [4, 11], [2, 12], [null, 13]];
    for (const [i, hour] of plan) {
      const job = (await dispatcher.req('POST', '/jobs', {
        jobType: 'drop_install', title: i === null ? 'No location' : `Stop ${i}`, ...(i === null ? {} : { location: point(lonAt(i), 30.27) }),
      })).json();
      const a = (await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId: crew, windowStart: at(hour), windowEnd: at(hour + 1) })).json();
      booked[i ?? -1] = { job: job.id, assignment: a.assignment?.id ?? a.id };
    }
  });
  afterAll(async () => env.close());

  it('suggests the street in order, saves the back and forth, and keeps unlocated jobs last', async () => {
    const res = await tech.req('GET', `/crews/${crew}/route?${qs}`);
    expect(res.statusCode).toBe(200);
    const route = res.json();
    expect(route.current.stops.map((s: { jobId: string }) => s.jobId)).toEqual([0, 3, 1, 4, 2, -1].map((i) => booked[i]!.job));
    expect(route.suggested.stops.map((s: { jobId: string }) => s.jobId)).toEqual([0, 1, 2, 3, 4, -1].map((i) => booked[i]!.job));
    expect(route.suggested.km).toBeCloseTo(3.8, 1); // four ~0.96 km hops
    expect(route.current.km).toBeGreaterThan(route.suggested.km * 2);
    expect(route.savedKm).toBeGreaterThan(5);
    expect(route.changed).toBe(true);
    expect(route.unlocated).toEqual([booked[-1]!.job]);
    expect(route.suggested.stops[1].legKm).toBeCloseTo(1, 0);
  });

  it('lets only planners apply it, then re-times the day into that order', async () => {
    const order = (await dispatcher.req('GET', `/crews/${crew}/route?${qs}`)).json().suggested.stops.map((s: { assignmentId: string }) => s.assignmentId);
    expect((await tech.req('POST', `/crews/${crew}/route/apply`, { ...range, order })).statusCode).toBe(403);
    expect((await dispatcher.req('POST', `/crews/${crew}/route/apply`, { ...range, order: order.slice(1) })).statusCode).toBe(409);

    const res = await dispatcher.req('POST', `/crews/${crew}/route/apply`, { ...range, order });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.moved).toBe(4); // stop 0 and the unlocated job keep their slots
    expect(body.route.changed).toBe(false);
    expect(body.route.current.stops.map((s: { windowStart: string }) => s.windowStart)).toEqual([8, 9, 10, 11, 12, 13].map(at));
    expect(body.route.current.stops.map((s: { jobId: string }) => s.jobId)).toEqual([0, 1, 2, 3, 4, -1].map((i) => booked[i]!.job));

    // Every move is an ordinary booking change, so it shows in the job's history.
    const events = (await dispatcher.req('GET', `/jobs/${booked[1]!.job}/history`)).json().events;
    expect(events.map((e: { type: string }) => e.type)).toContain('assignment.updated');
  });

  it('keeps a booking that is under way first and plans from where that crew is', async () => {
    const mine = (await tech.req('GET', `/jobs/${booked[4]!.job}/assignments`)).json().items[0];
    const patched = await tech.req('PATCH', `/assignments/${mine.id}`, { status: 'en_route' }, { 'if-match': `"${mine.version}"` });
    expect(patched.statusCode).toBe(200);
    const route = (await tech.req('GET', `/crews/${crew}/route?${qs}`)).json();
    expect(route.suggested.stops[0].jobId).toBe(booked[4]!.job);
    expect(route.suggested.stops.slice(1, 5).map((s: { jobId: string }) => s.jobId)).toEqual([3, 2, 1, 0].map((i) => booked[i]!.job));
  });

  it('rejects a range longer than a working day', async () => {
    const long = `from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(72))}`;
    expect((await tech.req('GET', `/crews/${crew}/route?${long}`)).statusCode).toBe(400);
  });
});
