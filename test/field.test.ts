import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { absolute, caller, makeCrew, orgId, point, sampleBytes, setupTestEnv, slot, upload, type Caller, type TestEnv } from './helpers.js';

const safety = { crew_lead: 'J. Kim', ppe_worn: true, traffic_control: 'not_needed', overhead_hazards: false, underground_marked: 'not_applicable' };

describe('Phase 2: field operations', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, techA: Caller, techB: Caller, contractor: Caller;
  let utility: string, acme: string;
  let crewA: string, crewB: string, acmeCrew: string;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
    const fieldScopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    techA = await caller(env, 'technician', { scopes: fieldScopes, departments: ['field_ops'], name: 'tech-a' });
    techB = await caller(env, 'technician', { scopes: fieldScopes, departments: ['field_ops'], name: 'tech-b' });
    utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    acme = await orgId(env.db, 'acme');
    contractor = await caller(env, 'contractor', { orgId: acme, scopes: fieldScopes, name: 'acme-tech' });
    crewA = await makeCrew(env, admin, 'crew-a', utility, [techA.clientId]);
    crewB = await makeCrew(env, admin, 'crew-b', utility, [techB.clientId]);
    acmeCrew = await makeCrew(env, admin, 'acme-1', acme, [contractor.clientId]);
  });
  afterAll(() => env.close());

  const newJob = async (over: Record<string, unknown> = {}) =>
    (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point(), ...over })).json();
  const book = (jobId: string, crewId: string, s = slot(), extra: object = {}) =>
    dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId, ...s, ...extra });

  describe('crews and scheduling', () => {
    it('reports double-bookings as warnings, not errors', async () => {
      const s = slot(72, 4);
      const j1 = await newJob();
      const j2 = await newJob();
      expect((await book(j1.id, crewA, s)).json().conflicts).toEqual([]);
      const second = await book(j2.id, crewA, { windowStart: new Date(Date.parse(s.windowStart) + 3_600_000).toISOString(), windowEnd: s.windowEnd });
      expect(second.statusCode).toBe(201);
      expect(second.json().conflicts).toEqual([expect.objectContaining({ jobId: j1.id, jobNumber: j1.number })]);
    });

    it("keeps jobs with the crew's org, and refuses silent cross-org moves", async () => {
      const job = await newJob();
      await book(job.id, acmeCrew);
      expect((await contractor.req('GET', `/jobs/${job.id}`)).statusCode).toBe(200);
      const toUtility = await book(job.id, crewA);
      expect(toUtility.statusCode).toBe(409);
      expect(toUtility.json().code).toBe('org_mismatch');
      expect((await book(job.id, crewA, slot(), { reassignOrg: true })).statusCode).toBe(201);
      expect((await contractor.req('GET', `/jobs/${job.id}`)).statusCode).toBe(404);
    });

    it('crews report progress; only planners re-plan', async () => {
      const job = await newJob();
      const a = (await book(job.id, crewA)).json().assignment;
      const ifMatch = (v: number) => ({ 'if-match': `"${v}"` });

      expect((await techB.req('PATCH', `/assignments/${a.id}`, { status: 'en_route' }, ifMatch(1))).statusCode).toBe(403); // not on crew A
      expect((await techA.req('PATCH', `/assignments/${a.id}`, slot(5), ifMatch(1))).statusCode).toBe(403); // not a planner
      const enRoute = await techA.req('PATCH', `/assignments/${a.id}`, { status: 'en_route' }, ifMatch(1));
      expect(enRoute.json().assignment).toMatchObject({ status: 'en_route', version: 2 });
      const bad = await techA.req('PATCH', `/assignments/${a.id}`, { status: 'completed' }, ifMatch(2));
      expect(bad.json()).toMatchObject({ code: 'invalid_status_change', details: { allowed: ['scheduled', 'on_site', 'cancelled'] } });
      await techA.req('PATCH', `/assignments/${a.id}`, { status: 'on_site' }, ifMatch(2));
      await techA.req('PATCH', `/assignments/${a.id}`, { status: 'completed', notes: 'done, customer happy' }, ifMatch(3));
      expect((await dispatcher.req('PATCH', `/assignments/${a.id}`, { status: 'cancelled' }, ifMatch(4))).json().code).toBe('assignment_closed');

      const types = (await admin.req('GET', `/jobs/${job.id}/history`)).json().events.map((e: { type: string }) => e.type);
      expect(types.filter((t: string) => t === 'assignment.updated')).toHaveLength(3);
    });

    it('the dispatch board shows bookings in range with job summaries', async () => {
      const job = await newJob({ title: 'board item', priority: 'high' });
      const s = slot(24 * 10, 2);
      await book(job.id, crewB, s);
      const board = (await dispatcher.req('GET', `/schedule?from=${encodeURIComponent(new Date(Date.parse(s.windowStart) - 3_600_000).toISOString())}&to=${encodeURIComponent(s.windowEnd)}`)).json();
      expect(board.items).toHaveLength(1);
      expect(board.items[0]).toMatchObject({
        crew: { key: 'crew-b' },
        job: { id: job.id, number: job.number, title: 'board item', priority: 'high', stage: 'received', location: { type: 'Point' } },
      });
      const acmeView = (await contractor.req('GET', '/schedule')).json().items;
      expect(acmeView.every((i: { crew: { orgId: string } }) => i.crew.orgId === acme)).toBe(true);
      expect((await dispatcher.req('GET', '/schedule?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z')).statusCode).toBe(400);
    });
  });

  describe('forms', () => {
    it('validates data, applicability, and de-duplicates offline resubmits', async () => {
      const job = await newJob();
      const bad = await techA.req('POST', `/jobs/${job.id}/forms`, { templateKey: 'site_safety', data: { ppe_worn: 'yes' } });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().code).toBe('invalid_form_data');
      const wrongType = await techA.req('POST', `/jobs/${job.id}/forms`, { templateKey: 'otdr_test', data: { wavelength_nm: 1550, fibers: [{ fiber: 1, loss_db: 0.2, pass: true }] } });
      expect(wrongType.json().code).toBe('form_not_applicable');

      const body = { templateKey: 'site_safety', data: safety, clientSubmissionId: 'device-42-sub-1' };
      const first = await techA.req('POST', `/jobs/${job.id}/forms`, body);
      const again = await techA.req('POST', `/jobs/${job.id}/forms`, body);
      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(200);
      expect(again.json().id).toBe(first.json().id);
      expect(first.json()).toMatchObject({ templateVersion: 1, stage: 'received' });
    });

    it('new form versions do not change past submissions', async () => {
      const job = await newJob();
      const v1 = (await techA.req('POST', `/jobs/${job.id}/forms`, { templateKey: 'site_safety', data: safety })).json();
      const published = await admin.req('POST', '/form-templates', {
        key: 'site_safety', name: 'Site Safety Checklist', schema: { type: 'object', required: ['crew_lead', 'tailboard_signed'], properties: { crew_lead: { type: 'string' }, tailboard_signed: { type: 'boolean' } } },
      });
      expect(published.json().version).toBe(2);
      expect((await techA.req('POST', `/jobs/${job.id}/forms`, { templateKey: 'site_safety', data: safety })).json().code).toBe('invalid_form_data');
      const old = (await techA.req('GET', `/form-submissions/${v1.id}`)).json();
      expect(old.templateVersion).toBe(1);
      // Pinning the old version still works for devices that have not synced yet.
      expect((await techA.req('POST', `/jobs/${job.id}/forms`, { templateKey: 'site_safety', templateVersion: 1, data: safety })).statusCode).toBe(201);
    });
  });

  describe('attachments', () => {
    it('uploads straight to storage and downloads via short-lived links', async () => {
      const job = await newJob();
      const bytes = sampleBytes('image/jpeg');
      const { complete, attachmentId } = await upload(techA, job.id, { bytes, tags: ['nid'] });
      expect(complete!.json()).toMatchObject({ status: 'stored', sizeBytes: bytes.length, kind: 'photo', stage: 'received' });
      expect((await techA.req('POST', `/attachments/${attachmentId}/complete`)).statusCode).toBe(200); // idempotent

      const meta = (await techA.req('GET', `/attachments/${attachmentId}`)).json();
      const downloaded = await fetch(absolute(techA, meta.downloadUrl));
      expect(Buffer.from(await downloaded.arrayBuffer()).equals(bytes)).toBe(true);
      const redirect = await techA.req('GET', `/attachments/${attachmentId}/download`);
      expect(redirect.statusCode).toBe(302);
    });

    it('rejects wrong types, size mismatches and unfinished uploads', async () => {
      const job = await newJob();
      expect((await upload(techA, job.id, { contentType: 'application/x-msdownload', filename: 'x.exe', kind: 'document' })).start.json().code).toBe('unsupported_content_type');
      expect((await upload(techA, job.id, { contentType: 'application/pdf', filename: 'x.pdf' })).start.json().code).toBe('unsupported_content_type'); // a photo must be an image
      // The server's own upload endpoint refuses the wrong size at once; with S3 the bucket takes it and complete reports it.
      const mismatch = await upload(techA, job.id, { declaredSize: 999, allowPutFailure: true });
      if (mismatch.complete) expect(mismatch.complete.json().code).toBe('size_mismatch');
      else expect(mismatch.put!.status).toBe(422);

      const started = (await techA.req('POST', `/jobs/${job.id}/attachments`, { kind: 'photo', filename: 'a.jpg', contentType: 'image/jpeg', sizeBytes: 10 })).json();
      const early = await techA.req('POST', `/attachments/${started.attachment.id}/complete`);
      expect(early.json().code).toBe('upload_missing');
      const listed = (await techA.req('GET', `/jobs/${job.id}/attachments`)).json().items;
      expect(listed).toEqual([]); // pending and failed uploads are not evidence
    });

    it('deleted attachments are kept for audit but stop counting as evidence', async () => {
      const job = await newJob();
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await upload(techA, job.id)).attachmentId!);
      await techA.req('DELETE', `/attachments/${ids[0]}`);
      expect((await techA.req('GET', `/jobs/${job.id}/attachments`)).json().items).toHaveLength(2);
      const atts = (await techA.req('GET', `/jobs/${job.id}/attachments?includeDeleted=true`)).json().items;
      expect(atts.find((a: { id: string }) => a.id === ids[0]).status).toBe('deleted');
      expect((await techB.req('DELETE', `/attachments/${ids[1]}`)).statusCode).toBe(403); // not the uploader, not a lead
    });
  });

  describe('offline sync', () => {
    it('pulls a full snapshot, then only what changed', async () => {
      const mine = await newJob({ title: 'sync mine' });
      const other = await newJob({ title: 'sync other' });
      await book(mine.id, crewB);
      await book(other.id, crewA);

      const full = (await techB.req('GET', '/sync?cursor=0')).json();
      expect(full.full).toBe(true);
      expect(full.jobIds).toContain(mine.id);
      expect(full.jobIds).not.toContain(other.id);
      const bundle = full.jobs.find((b: { job: { id: string } }) => b.job.id === mine.id);
      expect(bundle.assignments).toHaveLength(1);
      expect(full.formTemplates.map((t: { key: string }) => t.key)).toContain('site_safety');

      const quiet = (await techB.req('GET', `/sync?cursor=${full.cursor}`)).json();
      expect(quiet).toMatchObject({ full: false, jobs: [] });
      await dispatcher.req('PATCH', `/jobs/${mine.id}`, { title: 'sync mine (gate code 4411)' }, { 'if-match': `"${(await dispatcher.req('GET', `/jobs/${mine.id}`)).json().version}"` });
      await dispatcher.req('PATCH', `/jobs/${other.id}`, { title: 'not for B' }, { 'if-match': `"${(await dispatcher.req('GET', `/jobs/${other.id}`)).json().version}"` });
      const delta = (await techB.req('GET', `/sync?cursor=${quiet.cursor}`)).json();
      expect(delta.jobs.map((b: { job: { title: string } }) => b.job.title)).toEqual(['sync mine (gate code 4411)']);
    });

    it('replays an offline queue once, in order, with per-command results', async () => {
      const job = await newJob({ customData: { scheduled_date: '2026-12-20', appointment_window: 'pm' } });
      const a = (await book(job.id, crewB)).json().assignment;
      await dispatcher.req('POST', `/jobs/${job.id}/transitions`, { transition: 'schedule' });
      await dispatcher.req('POST', `/jobs/${job.id}/transitions`, { transition: 'ready_no_dig', input: { install_method: 'aerial' } });
      const version = (await techB.req('GET', `/jobs/${job.id}`)).json().version;

      const commands = [
        { id: randomUUID(), type: 'updateAssignment', assignmentId: a.id, payload: { status: 'on_site' } },
        { id: randomUUID(), type: 'transition', jobId: job.id, payload: { transition: 'start_install' } },
        { id: randomUUID(), type: 'submitForm', jobId: job.id, payload: { templateKey: 'site_safety', templateVersion: 1, data: safety } },
        { id: randomUUID(), type: 'updateJob', jobId: job.id, baseVersion: version, payload: { customData: { drop_length_ft: 140, ont_serial: 'ALCL0000BEEF', light_level_dbm: -19.2 } } },
        { id: randomUUID(), type: 'transition', jobId: job.id, payload: { transition: 'submit_for_qa' } }, // no photos yet
        { id: randomUUID(), type: 'transition', jobId: job.id, payload: { nope: true } },
      ];
      const res = (await techB.req('POST', '/sync/commands', { commands })).json().results;
      expect(res.map((r: { status: string }) => r.status)).toEqual(['applied', 'applied', 'applied', 'applied', 'rejected', 'rejected']);
      expect(res[3].warnings[0]).toMatch(/^stale_base_version/); // the start_install transition bumped the version
      expect(res[4].error).toMatchObject({ status: 409, code: 'guard_failed' });
      expect(res[4].error.details.failures.find((f: { guard: string }) => f.guard === 'attachments').message).toBe('needs 3 photo(s), has 0');
      expect(res[5].error.code).toBe('invalid_payload');

      // Retrying the whole batch (lost response) changes nothing.
      const retry = (await techB.req('POST', '/sync/commands', { commands })).json().results;
      expect(retry.every((r: { duplicate: boolean }) => r.duplicate)).toBe(true);
      const forms = (await techB.req('GET', `/jobs/${job.id}/forms`)).json().items;
      expect(forms).toHaveLength(1);
      expect(forms[0].clientSubmissionId).toBe(commands[2]!.id);
    });

    it('a tech who was offline while the job was reassigned gets a clear rejection', async () => {
      const job = await newJob({ customData: { scheduled_date: '2026-12-21', appointment_window: 'am', install_method: 'aerial' } });
      const a = (await book(job.id, crewB)).json().assignment;
      await dispatcher.req('POST', `/jobs/${job.id}/transitions`, { transition: 'schedule' });
      await dispatcher.req('POST', `/jobs/${job.id}/transitions`, { transition: 'ready_no_dig' });
      const before = (await techB.req('GET', '/sync?cursor=0')).json();
      expect(before.jobIds).toContain(job.id);

      // While tech B is offline, dispatch moves the job to crew A.
      await dispatcher.req('PATCH', `/assignments/${a.id}`, { status: 'cancelled' }, { 'if-match': `"${a.version}"` });
      await book(job.id, crewA);

      const res = (await techB.req('POST', '/sync/commands', {
        commands: [{ id: randomUUID(), type: 'transition', jobId: job.id, payload: { transition: 'start_install' } }],
      })).json().results;
      expect(res[0]).toMatchObject({ status: 'rejected', error: { status: 403, code: 'not_assigned' } });
      const after = (await techB.req('GET', `/sync?cursor=${before.cursor}`)).json();
      expect(after.jobIds).not.toContain(job.id); // device drops it locally
      expect((await techA.req('GET', '/sync?cursor=0')).json().jobIds).toContain(job.id);
    });
  });

  describe('dispatch board', () => {
    it('serves the web clients', async () => {
      const page = await env.app.inject({ method: 'GET', url: '/board/' });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('Dispatch · Fieldline');
      expect((await env.app.inject({ method: 'GET', url: '/board' })).statusCode).toBe(302);
      // Each page and every script it references load (the built Vue bundles; the map library is bundled with them).
      for (const pageUrl of ['/board/', '/admin/', '/portal/', '/ops/']) {
        const res = await env.app.inject({ method: 'GET', url: pageUrl });
        expect(res.statusCode, pageUrl).toBe(200);
        const srcs = [...res.body.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => new URL(m[1]!, `http://x${pageUrl}`).pathname);
        expect(srcs.length, pageUrl).toBeGreaterThan(0);
        for (const url of srcs) expect((await env.app.inject({ method: 'GET', url })).statusCode, url).toBe(200);
      }
    });

    it('answers the calls the board makes', async () => {
      const me = (await dispatcher.req('GET', '/me')).json();
      expect(me).toMatchObject({ clientId: dispatcher.clientId, role: 'dispatcher', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });

      const waiting = await newJob({ title: 'board-queue needle' });
      const booked = await newJob({ title: 'board-queue needle booked' });
      await book(booked.id, crewA);
      const queue = (await dispatcher.req('GET', '/jobs?hasAssignment=false&category=open,active&limit=200&q=needle')).json().items;
      expect(queue.map((j: { id: string }) => j.id)).toEqual([waiting.id]);
      expect((await dispatcher.req('GET', `/jobs?q=${encodeURIComponent(waiting.number)}`)).json().items).toHaveLength(1);
      expect((await dispatcher.req('GET', '/jobs?q=100%25')).statusCode).toBe(200); // LIKE wildcards are escaped

      const crews = (await dispatcher.req('GET', '/crews?active=true')).json().items;
      expect(crews.find((c: { id: string }) => c.id === crewA).members).toEqual([expect.objectContaining({ clientId: techA.clientId })]);
    });

    it('the change feed head lets a client follow only new changes', async () => {
      const watcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'events:read'] });
      const head = (await watcher.req('GET', '/events/head')).json().sequence;
      expect(head).toBeGreaterThan(0);
      const job = await newJob({ title: 'after head' });
      const events = (await watcher.req('GET', `/events?after=${head}&types=job.*`)).json().events;
      expect(events.map((e: { subject: string }) => e.subject)).toEqual([job.id]);
    });
  });
});
