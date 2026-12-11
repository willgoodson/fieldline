import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

describe('managing people, departments and companies', () => {
  let env: TestEnv;
  let admin: Caller;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin', { name: 'Admin' });
  });
  afterAll(async () => env.close());

  it('adds, renames and deletes a department, but not one still in use', async () => {
    expect((await admin.req('POST', '/departments', { key: 'aerial', name: 'Aerial' })).statusCode).toBe(201);
    expect((await admin.req('POST', '/departments', { key: 'aerial', name: 'Again' })).json().code).toBe('already_exists');
    expect((await admin.req('PATCH', '/departments/aerial', { name: 'Aerial construction' })).json().name).toBe('Aerial construction');

    const tech = (await admin.req('POST', '/clients', { name: 'Aerial tech', role: 'technician', scopes: ['jobs:read'], departments: ['aerial'] })).json();
    const blocked = await admin.req('DELETE', '/departments/aerial');
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: 'department_in_use', details: { people: 1 } });

    await admin.req('PATCH', `/clients/${tech.client.id}`, { departments: [] });
    const del = await admin.req('DELETE', '/departments/aerial');
    expect(del.statusCode, del.body).toBe(204);
    expect((await admin.req('GET', '/departments')).json().items.map((d: { key: string }) => d.key)).not.toContain('aerial');

    // field_ops is named by the seeded workflows.
    const seeded = await admin.req('DELETE', '/departments/field_ops');
    expect(seeded.statusCode).toBe(409);
    expect(seeded.json().details.workflows.length).toBeGreaterThan(0);
  });

  it('adds, renames and deletes a contractor company, but not one with people', async () => {
    const org = (await admin.req('POST', '/orgs', { key: 'acme-boring', name: 'Acme Boring', kind: 'contractor' })).json();
    expect((await admin.req('POST', '/orgs', { key: 'acme-boring', name: 'Dup', kind: 'contractor' })).statusCode).toBe(409);
    expect((await admin.req('PATCH', `/orgs/${org.id}`, { name: 'Acme Boring LLC' })).json().name).toBe('Acme Boring LLC');

    const sub = (await admin.req('POST', '/clients', { name: 'Acme lead', role: 'contractor', scopes: ['jobs:read'], orgId: org.id })).json();
    expect((await admin.req('DELETE', `/orgs/${org.id}`)).json()).toMatchObject({ code: 'org_in_use', details: { people: 1 } });
    // Moving the contractor out of every org is refused: contractors must belong to one.
    expect((await admin.req('PATCH', `/clients/${sub.client.id}`, { orgId: null })).json().code).toBe('org_required');

    const other = await orgId(env.db, 'other-co');
    await admin.req('PATCH', `/clients/${sub.client.id}`, { orgId: other });
    expect((await admin.req('DELETE', `/orgs/${org.id}`)).statusCode).toBe(204);

    const withCrew = (await admin.req('POST', '/orgs', { key: 'crewed', name: 'Crewed', kind: 'contractor' })).json();
    await makeCrew(env, admin, 'crewed-1', withCrew.id);
    expect((await admin.req('DELETE', `/orgs/${withCrew.id}`)).json().details.crews).toBe(1);
  });

  it('manages a person: role, company, reset secret, deactivate; and an admin cannot lock themselves out', async () => {
    const created = (await admin.req('POST', '/clients', { name: 'Sam Tech', role: 'technician', scopes: ['jobs:read', 'jobs:transition'] })).json();
    const id = created.client.id;
    const login = (secret: string) => env.app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'client_credentials', client_id: id, client_secret: secret } });
    expect((await login(created.secret)).statusCode).toBe(200);

    const reset = await admin.req('POST', `/clients/${id}/secret`);
    expect(reset.statusCode).toBe(200);
    expect((await login(created.secret)).statusCode).toBe(401);
    expect((await login(reset.json().secret)).statusCode).toBe(200);

    expect((await admin.req('PATCH', `/clients/${id}`, { role: 'department_lead', departments: ['field_ops'] })).json()).toMatchObject({ role: 'department_lead', departments: ['field_ops'] });
    expect((await admin.req('PATCH', `/clients/${id}`, { active: false })).json().active).toBe(false);
    expect((await login(reset.json().secret)).statusCode).toBe(401);

    expect((await admin.req('PATCH', `/clients/${admin.clientId}`, { active: false })).json().code).toBe('self_lockout');
    expect((await admin.req('PATCH', `/clients/${admin.clientId}`, { scopes: ['jobs:read'] })).json().code).toBe('self_lockout');
    expect((await admin.req('GET', '/scopes')).json().items).toContain('admin:clients');
  });

  it('records crew changes, and will not switch off a crew that still has bookings', async () => {
    const utility = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id;
    const tech = (await admin.req('POST', '/clients', { name: 'Crew tech', role: 'technician', scopes: ['jobs:read'] })).json().client;
    const crew = (await admin.req('POST', '/crews', { key: 'splice-9', name: 'Splice 9', orgId: utility, department: 'field_ops' })).json();
    expect((await admin.req('POST', '/crews', { key: 'splice-9', name: 'Again', orgId: utility })).json().code).toBe('already_exists');
    await admin.req('PUT', `/crews/${crew.id}/members/${tech.id}`, { isLead: true });
    await admin.req('DELETE', `/crews/${crew.id}/members/${tech.id}`);

    const job = (await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point() })).json();
    const a = (await admin.req('POST', `/jobs/${job.id}/assignments`, { crewId: crew.id, ...slot() })).json().assignment;
    const off = await admin.req('PATCH', `/crews/${crew.id}`, { active: false });
    expect(off.statusCode).toBe(409);
    expect(off.json()).toMatchObject({ code: 'crew_has_bookings', details: { jobs: [job.number] } });
    await admin.req('PATCH', `/assignments/${a.id}`, { status: 'cancelled' }, { 'if-match': `"${a.version}"` });
    expect((await admin.req('PATCH', `/crews/${crew.id}`, { active: false })).json().active).toBe(false);

    const { rows } = await env.db.query<{ type: string; data: { member?: { change: string }; changes?: object } }>(
      `SELECT type, data FROM events WHERE subject = $1 ORDER BY seq`, [`crew:${crew.id}`]);
    expect(rows.map((r) => r.data.member?.change ?? r.type)).toEqual(['crew.created', 'added', 'removed', 'crew.updated']);
    expect(rows.at(-1)!.data.changes).toEqual({ active: { from: true, to: false } });
  });

  it('only admins with admin:clients can manage people', async () => {
    const dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'admin:config'] });
    expect((await dispatcher.req('GET', '/clients')).statusCode).toBe(403);
    expect((await dispatcher.req('POST', `/clients/${admin.clientId}/secret`)).statusCode).toBe(403);
  });
});
