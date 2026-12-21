import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

/** Unfolds an ICS file into its logical lines. */
const lines = (ics: string) => ics.replace(/\r\n /g, '').split('\r\n').filter(Boolean);

describe('calendar feeds (iCalendar links)', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, tech: Caller, otherTech: Caller, contractor: Caller;
  let crewId = '', otherCrewId = '', jobId = '';

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    const scopes = ['jobs:read', 'jobs:write'];
    dispatcher = await caller(env, 'dispatcher', { scopes, name: 'dispatch' });
    tech = await caller(env, 'technician', { scopes: ['jobs:read'], departments: ['field_ops'], name: 'Tech One' });
    otherTech = await caller(env, 'technician', { scopes: ['jobs:read'], departments: ['noc'], name: 'Tech Two' });
    contractor = await caller(env, 'contractor', { scopes: ['jobs:read'], orgId: await orgId(env.db, 'acme') });
    const utility = await orgId(env.db, 'utility', 'internal');
    crewId = await makeCrew(env, admin, 'splice-1', utility, [tech.clientId]);
    otherCrewId = await makeCrew(env, admin, 'splice-2', utility, [otherTech.clientId], 'noc');
    jobId = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop; at Elm, rear', location: point(-97.74, 30.27), address: { line1: '12 Elm St', city: 'Austin' } })).json().id;
    expect((await dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId, ...slot(24, 2), notes: 'Gate code 1234\nCall first' })).statusCode).toBe(201);
    const cancelled = (await dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId, ...slot(72, 1) })).json().assignment;
    await env.db.query(`UPDATE assignments SET status = 'cancelled' WHERE id = $1`, [cancelled.id]);
    const far = (await dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId, ...slot(96, 1) })).json().assignment;
    await env.db.query(`UPDATE assignments SET window_start = window_start + interval '400 days', window_end = window_end + interval '400 days' WHERE id = $1`, [far.id]);
    await dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId: otherCrewId, ...slot(30, 1) });
  });
  afterAll(async () => { await env.close(); });

  const fetchIcs = async (url: string) => {
    const path = new URL(url).pathname;
    return env.app.inject({ url: path });
  };

  it('gives a crew member the crew link, made once and shared', async () => {
    const res = await tech.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: crewId });
    expect(res.statusCode).toBe(201);
    const feed = res.json();
    expect(feed).toMatchObject({ scope: 'crew', scopeId: crewId, name: 'splice-1', createdBy: 'Tech One' });
    expect(feed.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/calendar\/[A-Za-z0-9_-]{43}\.ics$/);
    expect(feed.webcalUrl).toBe(feed.url.replace('http://', 'webcal://'));
    const again = await dispatcher.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: crewId });
    expect(again.statusCode).toBe(200);
    expect(again.json().url).toBe(feed.url);
    // The token is not stored in the clear.
    const token = feed.url.split('/').pop().replace('.ics', '');
    const { rows } = await env.db.query('SELECT token_hash, token_sealed FROM calendar_feeds WHERE id = $1', [feed.id]);
    expect(rows[0].token_hash).not.toContain(token);
    expect(rows[0].token_sealed).toMatch(/^enc:v1:/);
  });

  it('serves a correct iCalendar file of the bookings, without signing in', async () => {
    const feed = (await tech.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: crewId })).json();
    const res = await fetchIcs(feed.url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(res.body.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(res.body.endsWith('END:VCALENDAR\r\n')).toBe(true);
    for (const l of res.body.split('\r\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    const ls = lines(res.body);
    expect(ls.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(1); // not the cancelled one, nor the one 400 days out
    const { rows } = await env.db.query(`SELECT id, window_start FROM assignments WHERE crew_id = $1 AND status <> 'cancelled' ORDER BY window_start LIMIT 1`, [crewId]);
    const start = new Date(rows[0].window_start).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    expect(ls).toContain(`UID:${rows[0].id}@fieldline`);
    expect(ls).toContain(`DTSTART:${start}`);
    expect(ls.some((l) => /^DTSTAMP:\d{8}T\d{6}Z$/.test(l))).toBe(true);
    expect(ls.find((l) => l.startsWith('SUMMARY:'))).toMatch(/^SUMMARY:\S+ Drop\\; at Elm\\, rear$/);
    expect(ls).toContain('LOCATION:12 Elm St\\, Austin');
    expect(ls).toContain('GEO:30.270000;-97.740000');
    expect(ls.find((l) => l.startsWith('DESCRIPTION:'))).toContain('Notes: Gate code 1234\\nCall first');
    expect(ls).toContain(`URL;VALUE=URI:${new URL(feed.url).origin}/workorders/#job=${jobId}`);
  });

  it('gives a person their own link with every crew they are on, and the department link to its people', async () => {
    expect((await tech.req('POST', '/calendar-feeds', { scope: 'person', scopeId: otherTech.clientId })).statusCode).toBe(403);
    const mine = (await tech.req('POST', '/calendar-feeds', { scope: 'person', scopeId: tech.clientId })).json();
    expect(lines((await fetchIcs(mine.url)).body).filter((l) => l.startsWith('SUMMARY:'))).toEqual([expect.stringMatching(/\(splice-1\)$/)]);
    expect((await admin.req('POST', '/calendar-feeds', { scope: 'person', scopeId: tech.clientId })).json().url).toBe(mine.url);

    expect((await otherTech.req('POST', '/calendar-feeds', { scope: 'department', scopeId: 'field_ops' })).statusCode).toBe(403);
    expect((await contractor.req('POST', '/calendar-feeds', { scope: 'department', scopeId: 'field_ops' })).statusCode).toBe(403);
    const dept = (await otherTech.req('POST', '/calendar-feeds', { scope: 'department', scopeId: 'noc' })).json();
    const summaries = lines((await fetchIcs(dept.url)).body).filter((l) => l.startsWith('SUMMARY:'));
    expect(summaries).toEqual([expect.stringMatching(/\(splice-2\)$/)]);

    expect((await otherTech.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: crewId })).statusCode).toBe(403);
    expect((await contractor.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: crewId })).statusCode).toBe(403);
    expect((await tech.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: 'crw_nope' })).statusCode).toBe(404);
  });

  it('rotates and turns off links at once', async () => {
    const feed = (await tech.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: crewId })).json();
    const rotated = await tech.req('POST', `/calendar-feeds/${feed.id}/rotate`);
    expect(rotated.statusCode).toBe(201);
    expect(rotated.json().url).not.toBe(feed.url);
    expect((await fetchIcs(feed.url)).statusCode).toBe(404);
    expect((await fetchIcs(rotated.json().url)).statusCode).toBe(200);
    expect((await otherTech.req('DELETE', `/calendar-feeds/${rotated.json().id}`)).statusCode).toBe(403);
    expect((await dispatcher.req('DELETE', `/calendar-feeds/${rotated.json().id}`)).statusCode).toBe(204);
    expect((await fetchIcs(rotated.json().url)).statusCode).toBe(404);
    expect((await env.app.inject({ url: '/calendar/not-a-real-token-at-all-not-a-real-token.ics' })).statusCode).toBe(404);

    const list = (await admin.req('GET', '/calendar-feeds')).json().items;
    expect(list.map((f: { scope: string }) => f.scope).sort()).toEqual(['department', 'person']);
    expect(list.every((f: { url: string }) => f.url === '')).toBe(true);
    expect((await tech.req('GET', '/calendar-feeds')).statusCode).toBe(403);
  });

  it('looks up the current link without ever making one', async () => {
    const q = `/calendar-feeds/current?scope=crew&scopeId=${otherCrewId}`;
    expect((await otherTech.req('GET', q)).statusCode).toBe(404);
    const { rows } = await env.db.query('SELECT count(*)::int AS n FROM calendar_feeds WHERE scope_id = $1', [otherCrewId]);
    expect(rows[0].n).toBe(0);
    const made = (await otherTech.req('POST', '/calendar-feeds', { scope: 'crew', scopeId: otherCrewId })).json();
    const found = await otherTech.req('GET', q);
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ id: made.id, url: made.url, name: 'splice-2' });
    expect((await tech.req('GET', q)).statusCode).toBe(403);
    expect((await otherTech.req('DELETE', `/calendar-feeds/${made.id}`)).statusCode).toBe(204);
    expect((await otherTech.req('GET', q)).statusCode).toBe(404);
  });

  it('stops a person link when the person is deactivated', async () => {
    const mine = (await tech.req('POST', '/calendar-feeds', { scope: 'person', scopeId: tech.clientId })).json();
    await env.db.query('UPDATE api_clients SET active = false WHERE id = $1', [tech.clientId]);
    expect((await fetchIcs(mine.url)).statusCode).toBe(404);
  });
});
