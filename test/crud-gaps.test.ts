import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, eventTypes, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

// The delete and unlink operations the UI's create/read/update/delete audit added.
describe('delete and unlink operations', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, tech: Caller, reader: Caller;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin', { name: 'Ada Admin' });
    const scopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    dispatcher = await caller(env, 'dispatcher', { scopes, name: 'Dana Dispatch' });
    tech = await caller(env, 'technician', { scopes, departments: ['field_ops'], name: 'Toni Tech' });
    reader = await caller(env, 'read_only', { scopes: ['jobs:read'], name: 'Rae Reader' });
  });
  afterAll(async () => env?.close());

  describe('DELETE /jobs/{id}/external-refs/{system}/{externalId}', () => {
    it('unlinks a record, bumps the version, emits an event, and lets it be linked again', async () => {
      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Linked', location: point() })).json();
      const linked = await dispatcher.req('POST', `/jobs/${job.id}/external-refs`, { system: 'bss', externalId: 'SO-1' });
      expect(linked.statusCode).toBe(200);
      const res = await dispatcher.req('DELETE', `/jobs/${job.id}/external-refs/bss/SO-1`);
      expect(res.statusCode).toBe(200);
      expect(res.json().externalRefs).toEqual([]);
      expect(Number(String(res.headers.etag ?? '').replace(/\D/g, ''))).toBe(res.json().version);
      expect(res.json().version).toBeGreaterThan(linked.json().version);
      expect(await eventTypes(env.db, job.id)).toContain('job.external_ref_unlinked');
      // The change is in the job's history, with who did it.
      const hist = (await dispatcher.req('GET', `/jobs/${job.id}/history`)).json().events.find((e: { type: string }) => e.type.endsWith('external_ref_unlinked'));
      expect(hist.data.externalRef).toEqual({ system: 'bss', externalId: 'SO-1' });
      expect((await dispatcher.req('POST', `/jobs/${job.id}/external-refs`, { system: 'bss', externalId: 'SO-1' })).statusCode).toBe(200);
    });

    it('answers 404 for a link the job does not have, and 404 for a link on another job', async () => {
      const a = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'A', location: point() })).json();
      const b = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'B', location: point() })).json();
      await dispatcher.req('POST', `/jobs/${a.id}/external-refs`, { system: 'gis', externalId: 'F-9' });
      const missing = await dispatcher.req('DELETE', `/jobs/${a.id}/external-refs/gis/nope`);
      expect(missing.statusCode).toBe(404);
      expect(missing.headers['content-type']).toContain('problem+json');
      expect((await dispatcher.req('DELETE', `/jobs/${b.id}/external-refs/gis/F-9`)).statusCode).toBe(404);
      expect((await dispatcher.req('DELETE', '/jobs/job_nope/external-refs/gis/F-9')).statusCode).toBe(404);
    });

    it('needs jobs:write, and a technician not booked on the job cannot unlink', async () => {
      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Guarded', location: point() })).json();
      await dispatcher.req('POST', `/jobs/${job.id}/external-refs`, { system: 'bss', externalId: 'SO-77' });
      expect((await reader.req('DELETE', `/jobs/${job.id}/external-refs/bss/SO-77`)).statusCode).toBe(403);
      expect((await tech.req('DELETE', `/jobs/${job.id}/external-refs/bss/SO-77`)).statusCode).toBe(403);
      expect((await dispatcher.req('GET', `/jobs/${job.id}`)).json().externalRefs).toHaveLength(1);
    });
  });

  describe('DELETE /usage-codes/{code}', () => {
    it('deletes a code nothing used and refuses one with entries', async () => {
      expect((await admin.req('PUT', '/usage-codes/TYPO-1', { kind: 'material', name: 'Typo', unit: 'ft' })).statusCode).toBe(201);
      expect((await admin.req('DELETE', '/usage-codes/TYPO-1')).statusCode).toBe(204);
      expect((await admin.req('GET', '/usage-codes')).json().items.some((c: { code: string }) => c.code === 'TYPO-1')).toBe(false);
      expect((await admin.req('DELETE', '/usage-codes/TYPO-1')).statusCode).toBe(404);

      expect((await admin.req('PUT', '/usage-codes/USED-1', { kind: 'material', name: 'Used', unit: 'ft' })).statusCode).toBe(201);
      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Uses code', location: point() })).json();
      expect((await dispatcher.req('POST', `/jobs/${job.id}/usage`, { code: 'USED-1', quantity: 5, workDate: '2026-12-01' })).statusCode).toBe(201);
      const refused = await admin.req('DELETE', '/usage-codes/USED-1');
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'code_in_use', details: { entries: 1 } });
      expect(refused.json().title).toContain('Deactivate');
    });

    it('needs admin:config', async () => {
      expect((await dispatcher.req('DELETE', '/usage-codes/USED-1')).statusCode).toBe(403);
    });
  });

  describe('DELETE /crews/{id}', () => {
    it('deletes a crew that was never booked, taking its members off, and emits crew.deleted', async () => {
      const utility = await orgId(env.db, 'utility', 'internal');
      const crewId = await makeCrew(env, admin, 'oops-crew', utility, [tech.clientId]);
      const res = await admin.req('DELETE', `/crews/${crewId}`);
      expect(res.statusCode).toBe(204);
      expect((await admin.req('GET', `/crews/${crewId}`)).statusCode).toBe(404);
      const { rows } = await env.db.query(`SELECT data FROM events WHERE type = 'crew.deleted' AND subject = $1`, [`crew:${crewId}`]);
      expect(rows).toHaveLength(1);
      expect(rows[0].data.crew.members.map((m: { clientId: string }) => m.clientId)).toEqual([tech.clientId]);
      const { rowCount } = await env.db.query('SELECT 1 FROM crew_members WHERE crew_id = $1', [crewId]);
      expect(rowCount).toBe(0);
      expect((await admin.req('DELETE', `/crews/${crewId}`)).statusCode).toBe(404);
    });

    it('refuses a crew with bookings, and says to deactivate it', async () => {
      const utility = await orgId(env.db, 'utility', 'internal');
      const crewId = await makeCrew(env, admin, 'busy-crew', utility, [tech.clientId]);
      const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Booked', location: point() })).json();
      const booking = await dispatcher.req('POST', `/jobs/${job.id}/assignments`, { crewId, ...slot(24) });
      expect(booking.statusCode).toBe(201);
      // Even a cancelled booking is history that points at the crew.
      await dispatcher.req('PATCH', `/assignments/${booking.json().id}`, { status: 'cancelled' }, { 'if-match': String(booking.json().version) });
      const refused = await admin.req('DELETE', `/crews/${crewId}`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'crew_in_use', details: { bookings: 1 } });
      expect(refused.json().title).toContain('Deactivate');
      expect((await admin.req('GET', `/crews/${crewId}`)).statusCode).toBe(200);
    });

    it('needs admin:config', async () => {
      const utility = await orgId(env.db, 'utility', 'internal');
      const crewId = await makeCrew(env, admin, 'guarded-crew', utility);
      expect((await dispatcher.req('DELETE', `/crews/${crewId}`)).statusCode).toBe(403);
    });
  });

  describe('DELETE /integrations/{key}', () => {
    it('deletes an integration that never got a message and switches its service client off', async () => {
      const put = await admin.req('PUT', '/integrations/spare', { adapter: 'bss', name: 'Spare BSS' });
      expect(put.statusCode).toBe(201);
      const clientId = put.json().integration.clientId;
      expect((await admin.req('DELETE', '/integrations/spare')).statusCode).toBe(204);
      expect((await admin.req('GET', '/integrations')).json().items.some((i: { key: string }) => i.key === 'spare')).toBe(false);
      expect((await admin.req('DELETE', '/integrations/spare')).statusCode).toBe(404);
      const { rows } = await env.db.query('SELECT active FROM api_clients WHERE id = $1', [clientId]);
      expect(rows[0].active).toBe(false);
    });

    it('refuses one with a message log, and needs integrations:manage', async () => {
      const put = await admin.req('PUT', '/integrations/logged', { adapter: 'bss', name: 'Logged BSS' });
      const clientId = put.json().integration.clientId;
      await env.db.query(
        `INSERT INTO integration_messages (id, integration, message_id, type, payload, status) VALUES ('msg_t1', 'logged', 'm1', 'x', '{}', 'ignored')`);
      const refused = await admin.req('DELETE', '/integrations/logged');
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'integration_in_use', details: { messages: 1 } });
      expect((await dispatcher.req('DELETE', '/integrations/logged')).statusCode).toBe(403);
      const { rows } = await env.db.query('SELECT active FROM api_clients WHERE id = $1', [clientId]);
      expect(rows[0].active).toBe(true);
    });
  });
});
