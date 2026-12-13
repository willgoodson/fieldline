import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';
import { DROP_INSTALL_WORKFLOW } from '../src/seed/fiber.js';

describe('platform guarantees', () => {
  let env: TestEnv;
  let admin: Caller;
  let svc: Caller;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    svc = await caller(env, 'service', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read'] });
  });
  afterAll(() => env.close());

  const newJob = (c: Caller, over: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    c.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point(), ...over }, headers);

  describe('authentication and errors', () => {
    it('requires a valid token and the right scope', async () => {
      const anon = await env.app.inject({ method: 'GET', url: '/jobs' });
      expect(anon.statusCode).toBe(401);
      expect(anon.headers['content-type']).toContain('application/problem+json');
      const bad = await env.app.inject({ method: 'GET', url: '/jobs', headers: { authorization: 'Bearer nope' } });
      expect(bad.statusCode).toBe(401);
      const readOnly = await caller(env, 'read_only', { scopes: ['jobs:read'] });
      const forbidden = await newJob(readOnly);
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toMatchObject({ code: 'forbidden', title: 'missing scope: jobs:write' });
    });

    it('rejects bad client credentials and supports HTTP Basic + scope narrowing', async () => {
      const wrong = await env.app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'client_credentials', client_id: svc.clientId, client_secret: 'x' } });
      expect(wrong.statusCode).toBe(401);
      expect(wrong.json()).toEqual({ error: 'invalid_client' });

      const created = await admin.req('POST', '/clients', { name: 'gis', role: 'service', scopes: ['jobs:read', 'events:read'] });
      const { client, secret } = created.json();
      const basic = Buffer.from(`${client.id}:${secret}`).toString('base64');
      const tok = await env.app.inject({
        method: 'POST', url: '/oauth/token', headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'grant_type=client_credentials&scope=jobs:read',
      });
      expect(tok.statusCode).toBe(200);
      expect(tok.json().scope).toBe('jobs:read');
      const events = await env.app.inject({ method: 'GET', url: '/events', headers: { authorization: `Bearer ${tok.json().access_token}` } });
      expect(events.statusCode).toBe(403);

      // Deactivation takes effect immediately, even for unexpired tokens.
      await admin.req('PATCH', `/clients/${client.id}`, { active: false });
      const after = await env.app.inject({ method: 'GET', url: '/jobs', headers: { authorization: `Bearer ${tok.json().access_token}` } });
      expect(after.statusCode).toBe(401);
    });

    it('validates request bodies and geometry', async () => {
      const missing = await svc.req('POST', '/jobs', { jobType: 'drop_install' });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().code).toBe('validation_failed');
      const geo = await newJob(svc, { location: { type: 'Point', coordinates: [200, 95] } });
      expect(geo.json().code).toBe('invalid_location');
      const unknownType = await newJob(svc, { jobType: 'unicorn' });
      expect(unknownType.statusCode).toBe(404);
      const unknownOrg = await newJob(svc, { assignedOrgId: 'org_missing' });
      expect(unknownOrg.json()).toMatchObject({ status: 422, code: 'invalid_reference' });
      const notFound = await svc.req('GET', '/nope');
      expect(notFound.json().code).toBe('not_found');
    });
  });

  describe('idempotency', () => {
    it('replays the stored response for a retried request', async () => {
      const first = await newJob(svc, { title: 'idem' }, { 'idempotency-key': 'k-1' });
      const retry = await newJob(svc, { title: 'idem' }, { 'idempotency-key': 'k-1' });
      expect(first.statusCode).toBe(201);
      expect(retry.statusCode).toBe(201);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(retry.json().id).toBe(first.json().id);
      expect(retry.headers.etag).toBe(first.headers.etag);
      const count = await env.db.query(`SELECT count(*)::int AS n FROM jobs WHERE title = 'idem'`);
      expect(count.rows[0].n).toBe(1);
    });

    it('rejects reuse of a key for a different request', async () => {
      await newJob(svc, { title: 'a' }, { 'idempotency-key': 'k-2' });
      const reuse = await newJob(svc, { title: 'b' }, { 'idempotency-key': 'k-2' });
      expect(reuse.statusCode).toBe(422);
      expect(reuse.json().code).toBe('idempotency_key_reused');
    });

    it('keys are per client', async () => {
      const other = await caller(env, 'service', { scopes: ['jobs:write'] });
      const a = await newJob(svc, { title: 'c' }, { 'idempotency-key': 'shared' });
      const b = await newJob(other, { title: 'c' }, { 'idempotency-key': 'shared' });
      expect(a.json().id).not.toBe(b.json().id);
    });
  });

  describe('concurrency', () => {
    it('parallel upserts of one external record create exactly one job', async () => {
      const body = { jobType: 'drop_install', title: 'Race', location: point() };
      const results = await Promise.all(Array.from({ length: 8 }, () => svc.req('PUT', '/jobs/by-external-ref/bss/RACE-1', body)));
      const statuses = results.map((r) => r.statusCode).sort();
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 200)).toHaveLength(7);
      expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    });

    it('two writers with the same ETag: one wins, one gets 412', async () => {
      const job = (await newJob(svc)).json();
      const [a, b] = await Promise.all([
        svc.req('PATCH', `/jobs/${job.id}`, { title: 'A' }, { 'if-match': '"1"' }),
        svc.req('PATCH', `/jobs/${job.id}`, { title: 'B' }, { 'if-match': '"1"' }),
      ]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 412]);
    });

    it('external refs cannot be claimed by two jobs', async () => {
      const a = (await newJob(svc, { externalRefs: [{ system: 'gis', externalId: 'FDH-7' }] })).json();
      const b = (await newJob(svc)).json();
      const res = await svc.req('POST', `/jobs/${b.id}/external-refs`, { system: 'gis', externalId: 'FDH-7' });
      expect(res.statusCode).toBe(409);
      expect(res.json().details).toEqual({ jobId: a.id });
    });

    it('the change feed never skips events written concurrently', async () => {
      const start = (await svc.req('GET', '/events?limit=1000')).json().nextCursor;
      await Promise.all(Array.from({ length: 25 }, (_, i) => newJob(svc, { title: `burst-${i}` })));
      const seen: string[] = [];
      let cursor = start;
      for (;;) {
        const page = (await svc.req('GET', `/events?after=${cursor}&limit=7&types=job.created`)).json();
        if (!page.events.length) break;
        seen.push(...page.events.map((e: { subject: string }) => e.subject));
        const seqs = page.events.map((e: { sequence: number }) => e.sequence);
        expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
        cursor = page.nextCursor;
      }
      expect(seen).toHaveLength(25);
      expect(new Set(seen).size).toBe(25);
    });
  });

  describe('scoping', () => {
    it('contractors only see and act on jobs assigned to their org', async () => {
      const acme = await orgId(env.db, 'acme-fiber');
      const other = await orgId(env.db, 'other-co');
      const contractor = await caller(env, 'contractor', { orgId: acme, scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read'] });
      const mine = (await newJob(svc, { title: 'acme job', assignedOrgId: acme })).json();
      const theirs = (await newJob(svc, { title: 'other job', assignedOrgId: other })).json();

      expect((await contractor.req('GET', `/jobs/${theirs.id}`)).statusCode).toBe(404);
      expect((await contractor.req('GET', `/jobs/${mine.id}`)).statusCode).toBe(200);
      const list = (await contractor.req('GET', '/jobs?limit=200')).json().items;
      expect(list.every((j: { assignedOrgId: string }) => j.assignedOrgId === acme)).toBe(true);

      // Field data yes, reassignment no.
      expect((await contractor.req('PATCH', `/jobs/${mine.id}`, { customData: { drop_length_ft: 90 } }, { 'if-match': '"1"' })).statusCode).toBe(200);
      const reassign = await contractor.req('PATCH', `/jobs/${mine.id}`, { assignedOrgId: other }, { 'if-match': '"2"' });
      expect(reassign.statusCode).toBe(403);

      const feed = (await contractor.req('GET', '/events?limit=1000')).json().events;
      expect(feed.length).toBeGreaterThan(0);
      expect(feed.every((e: { subject: string }) => e.subject === mine.id)).toBe(true);
      expect((await contractor.req('POST', '/webhooks', { name: 'x', url: 'https://example.test/h', eventTypes: ['*'] })).statusCode).toBe(403);
    });
  });

  describe('fiber cut (emergency)', () => {
    it('dispatches immediately without waiting for a locate, and closes only with evidence', async () => {
      const noc = await caller(env, 'service', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], name: 'noc' });
      const res = await noc.req('PUT', '/jobs/by-external-ref/noc/ALARM-5521', {
        jobType: 'fiber_cut', title: 'Cut on FM 2222 span 14', location: { type: 'LineString', coordinates: [[-97.8, 30.35], [-97.79, 30.36]] },
        customData: { noc_alarm_id: 'ALARM-5521', affected_customers: 412 },
      });
      const cut = res.json();
      expect(cut).toMatchObject({ priority: 'emergency', stage: { key: 'reported', department: 'noc' }, location: { type: 'LineString' } });
      const id = cut.id;
      const go = (c: Caller, t: string, input?: object) => c.req('POST', `/jobs/${id}/transitions`, { transition: t, input });
      const lead = await caller(env, 'department_lead', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });

      const notYet = (await go(noc, 'dispatch')).json();
      expect(notYet.details.failures.map((f: { guard: string }) => f.guard)).toEqual(['hasAssignment']);
      const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
      await noc.req('POST', `/jobs/${id}/assignments`, { crewId: await makeCrew(env, admin, 'cut-crew', utility), ...slot(1) });
      expect((await go(noc, 'dispatch')).json()).toMatchObject({ stage: { key: 'dispatched' }, onHold: false });
      expect((await go(lead, 'arrive')).json().stage.key).toBe('on_site');
      const noForm = (await go(lead, 'begin_restoration', { cut_cause: 'dig_in', fiber_count: 144 })).json();
      expect(noForm.details.failures[0].message).toBe("form 'site_safety' has not been submitted in this stage");
      await lead.req('POST', `/jobs/${id}/forms`, {
        templateKey: 'site_safety',
        data: { crew_lead: 'M. Diaz', ppe_worn: true, traffic_control: 'flagger', overhead_hazards: true, underground_marked: 'no' },
      });
      // The on-site checklist created on arrival comes first.
      const checklistBlocked = (await go(lead, 'begin_restoration', { cut_cause: 'dig_in', fiber_count: 144 })).json();
      expect(checklistBlocked.details.failures.map((f: { guard: string }) => f.guard)).toEqual(['tasksComplete']);
      const onSite = ((await admin.req('GET', `/jobs/${id}/tasks`)).json().items as { id: string; version: number; department: string }[])
        .filter((t) => t.department === 'field_ops');
      expect(onSite).toHaveLength(3);
      for (const t of onSite) expect((await admin.req('PATCH', `/tasks/${t.id}`, { status: 'done' }, { 'if-match': `"${t.version}"` })).statusCode).toBe(200);
      expect((await go(lead, 'begin_restoration', { cut_cause: 'dig_in', fiber_count: 144 })).json().stage.key).toBe('restoring');
      expect((await go(lead, 'restore', { restored_at: '2026-12-10T22:15:00Z', otdr_verified: true })).json().stage.key).toBe('restored');

      const blocked = (await go(lead, 'close', { permanent_repair_needed: true })).json();
      expect(blocked.code).toBe('guard_failed');
      expect(blocked.details.failures[0].message).toBe('3 task(s) still open');

      const tasks = ((await lead.req('GET', `/jobs/${id}/tasks`)).json().items as { status: string; department: string }[]).filter((t) => t.status === 'open');
      expect(tasks.map((t) => t.department).sort()).toEqual(['locates', 'noc', 'noc']);
      for (const t of tasks as unknown as { id: string; version: number }[]) await lead.req('PATCH', `/tasks/${t.id}`, { status: 'done' }, { 'if-match': `"${t.version}"` });
      // The blocked attempt was rolled back, input included, so it is sent again.
      expect((await go(lead, 'close', { permanent_repair_needed: true })).json().stage.category).toBe('done');
    });

    it('cancelling needs a reason and cleans up open work', async () => {
      const job = (await newJob(svc, { jobType: 'fiber_cut', title: 'false alarm' })).json();
      await svc.req('POST', `/jobs/${job.id}/holds`, { type: 'weather', reason: 'lightning' });
      expect((await svc.req('POST', `/jobs/${job.id}/transitions`, { transition: 'cancel' })).statusCode).toBe(409);
      const cancelled = await svc.req('POST', `/jobs/${job.id}/transitions`, { transition: 'cancel', input: { cancel_reason: 'alarm flapped' } });
      expect(cancelled.json()).toMatchObject({ stage: { category: 'cancelled' }, onHold: false });
      const tasks = (await svc.req('GET', `/jobs/${job.id}/tasks`)).json().items;
      expect(tasks.every((t: { status: string }) => t.status === 'cancelled')).toBe(true);
      const unknown = await svc.req('POST', `/jobs/${job.id}/transitions`, { transition: 'dispatch' });
      expect(unknown.json().code).toBe('transition_not_available');
    });
  });

  describe('workflow versioning', () => {
    it('publishing a new version affects new jobs only', async () => {
      const before = (await newJob(svc, { title: 'on v1' })).json();
      const v2 = structuredClone(DROP_INSTALL_WORKFLOW);
      v2.stages.splice(1, 0, { key: 'site_survey', name: 'Site Survey', category: 'active', department: 'engineering' });
      v2.transitions.push({ key: 'survey', name: 'Survey site', from: ['received'], to: 'site_survey' });
      v2.transitions.find((t) => t.key === 'schedule')!.from = ['received', 'site_survey'];

      const invalid = await admin.req('PUT', '/workflows/drop_install/draft', { name: 'Drop Install', definition: { ...v2, initialStage: 'nowhere' } });
      expect(invalid.statusCode).toBe(422);
      const draft = await admin.req('PUT', '/workflows/drop_install/draft', { name: 'Drop Install v2', definition: v2 });
      expect(draft.json()).toMatchObject({ version: 2, status: 'draft' });
      // Drafts are not used until published.
      expect((await newJob(svc)).json().workflow.version).toBe(1);
      expect((await admin.req('POST', '/workflows/drop_install/draft/publish')).json()).toMatchObject({ version: 2, status: 'published' });

      const after = (await newJob(svc, { title: 'on v2' })).json();
      expect(after.workflow.version).toBe(2);
      const oldT = (await svc.req('GET', `/jobs/${before.id}/transitions`)).json().transitions.map((t: { key: string }) => t.key);
      const newT = (await svc.req('GET', `/jobs/${after.id}/transitions`)).json().transitions.map((t: { key: string }) => t.key);
      expect(oldT).not.toContain('survey');
      expect(newT).toContain('survey');
      const list = (await svc.req('GET', '/workflows')).json().items.find((w: { key: string }) => w.key === 'drop_install');
      expect(list.versions.map((v: { version: number }) => v.version)).toEqual([1, 2]);
    });
  });

  describe('querying', () => {
    it('filters by geography, custom data, stage and paginates', async () => {
      const far = (await newJob(svc, { title: 'geo-far', location: point(-96.8, 32.78) })).json();
      const near = (await newJob(svc, { title: 'geo-near', location: point(-97.7431, 30.2672), customData: { service_tier: '2G' } })).json();
      const nearIds = (await svc.req('GET', '/jobs?near=-97.743,30.267,500&limit=200')).json().items.map((j: { id: string }) => j.id);
      expect(nearIds).toContain(near.id);
      expect(nearIds).not.toContain(far.id);
      const bbox = (await svc.req('GET', '/jobs?bbox=-97,32,-96,33')).json().items.map((j: { id: string }) => j.id);
      expect(bbox).toEqual([far.id]);
      const cd = (await svc.req('GET', `/jobs?customData=${encodeURIComponent('{"service_tier":"2G"}')}`)).json().items;
      expect(cd.map((j: { id: string }) => j.id)).toEqual([near.id]);

      const all: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { items: { id: string }[]; nextCursor: string | null } = (await svc.req('GET', `/jobs?jobType=drop_install&stage=received&limit=5${cursor ? `&cursor=${cursor}` : ''}`)).json();
        all.push(...page.items.map((j) => j.id));
        cursor = page.nextCursor;
      } while (cursor);
      const total = (await env.db.query(`SELECT count(*)::int AS n FROM jobs WHERE job_type = 'drop_install' AND stage = 'received'`)).rows[0].n;
      expect(all).toHaveLength(total);
      expect(new Set(all).size).toBe(total);
      expect((await svc.req('GET', '/jobs?bbox=1,2,3')).statusCode).toBe(400);
    });
  });

  it('serves a valid OpenAPI 3.1 document', async () => {
    const spec = (await env.app.inject({ method: 'GET', url: '/openapi.json' })).json();
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/jobs', '/jobs/{id}/transitions', '/events', '/webhooks']));
  });
});
