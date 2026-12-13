import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, eventTypes, makeCrew, orgId, point, setupTestEnv, slot, type Caller, type TestEnv } from './helpers.js';

describe('job notes', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller, tech: Caller, otherTech: Caller, scheduler: Caller, contractor: Caller, rival: Caller;
  let jobId: string, jobNumber: string, contractorJobId: string;
  const inbox = async (c: Caller) => (await c.req('GET', '/me/notifications')).json();
  const notes = async (c: Caller, id = jobId) => (await c.req('GET', `/jobs/${id}/comments`)).json().items as { body: string | null; visibility: string }[];

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin', { name: 'Ada Admin' });
    const scopes = ['jobs:read', 'jobs:write', 'jobs:transition'];
    dispatcher = await caller(env, 'dispatcher', { scopes, name: 'Dana Dispatch' });
    tech = await caller(env, 'technician', { scopes, departments: ['field_ops'], name: 'Toni Tech' });
    otherTech = await caller(env, 'technician', { scopes, departments: ['field_ops'], name: 'Other Tech' });
    scheduler = await caller(env, 'department_lead', { scopes, departments: ['scheduling'], name: 'Sam Scheduler' });
    const acme = await orgId(env.db, 'acme');
    contractor = await caller(env, 'contractor', { scopes, orgId: acme, name: 'Acme Crew' });
    rival = await caller(env, 'contractor', { scopes, orgId: await orgId(env.db, 'rival'), name: 'Rival Crew' });

    const utility = await orgId(env.db, 'utility', 'internal');
    const crew = await makeCrew(env, admin, 'notes-crew', utility, [tech.clientId]);
    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop', location: point() })).json();
    jobId = job.id;
    jobNumber = job.number;
    expect((await dispatcher.req('POST', `/jobs/${jobId}/assignments`, { crewId: crew, ...slot(24) })).statusCode).toBe(201);

    const acmeCrew = await makeCrew(env, admin, 'acme-crew', acme, [contractor.clientId]);
    contractorJobId = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Contracted drop', location: point() })).json().id;
    expect((await dispatcher.req('POST', `/jobs/${contractorJobId}/assignments`, { crewId: acmeCrew, ...slot(24), reassignOrg: true })).statusCode).toBe(201);
  });
  afterAll(async () => env?.close());

  it('starts empty and shows author name, role and time', async () => {
    expect(await notes(tech)).toEqual([]);
    const res = await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: '  Gate code is 4471.  ' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      jobId, body: 'Gate code is 4471.', visibility: 'everyone', deletedAt: null, editedAt: null,
      author: { clientId: dispatcher.clientId, name: 'Dana Dispatch', role: 'dispatcher' },
    });
    expect(Date.parse(res.json().createdAt)).toBeGreaterThan(Date.now() - 60_000);
    expect((await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: '   ' })).statusCode).toBe(400);
  });

  it('hides office-only notes from the field and keeps other companies out', async () => {
    expect((await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'Customer disputes last bill', visibility: 'office' })).statusCode).toBe(201);
    expect((await notes(dispatcher)).map((n) => n.visibility)).toEqual(['everyone', 'office']);
    expect((await notes(tech)).map((n) => n.body)).toEqual(['Gate code is 4471.']);
    // Field users cannot write office-only notes.
    expect((await tech.req('POST', `/jobs/${jobId}/comments`, { body: 'x', visibility: 'office' })).statusCode).toBe(403);

    // Contractor job: an office note is hidden from the contractor; another company gets 404 on everything.
    const office = (await dispatcher.req('POST', `/jobs/${contractorJobId}/comments`, { body: 'Check their invoice', visibility: 'office' })).json();
    const shared = (await dispatcher.req('POST', `/jobs/${contractorJobId}/comments`, { body: 'Bring the long ladder' })).json();
    expect((await notes(contractor, contractorJobId)).map((n) => n.body)).toEqual(['Bring the long ladder']);
    expect((await contractor.req('PATCH', `/comments/${office.id}`, { body: 'x' })).statusCode).toBe(404);
    expect((await contractor.req('GET', `/jobs/${jobId}/comments`)).statusCode).toBe(404);
    expect((await rival.req('GET', `/jobs/${contractorJobId}/comments`)).statusCode).toBe(404);
    expect((await rival.req('POST', `/jobs/${contractorJobId}/comments`, { body: 'hello' })).statusCode).toBe(404);
    expect((await rival.req('DELETE', `/comments/${shared.id}`)).statusCode).toBe(404);

    // The change feed is readable by the field, so office-only text stays out of events.
    const { rows } = await env.db.query(`SELECT data FROM events WHERE type = 'comment.added' AND data->'comment'->>'id' = $1`, [office.id]);
    expect(rows[0].data.comment).toMatchObject({ body: null, bodyWithheld: true, visibility: 'office' });
  });

  it('pages with after and limit', async () => {
    const all = (await dispatcher.req('GET', `/jobs/${jobId}/comments`)).json();
    expect(all.nextAfter).toBeNull();
    const first = (await dispatcher.req('GET', `/jobs/${jobId}/comments?limit=1`)).json();
    expect(first.items).toHaveLength(1);
    const rest = (await dispatcher.req('GET', `/jobs/${jobId}/comments?after=${first.nextAfter}`)).json();
    expect([...first.items, ...rest.items].map((n: { id: string }) => n.id)).toEqual(all.items.map((n: { id: string }) => n.id));
  });

  it('stores a note once per clientCommentId and honours Idempotency-Key', async () => {
    const body = { body: 'Dog in the yard', clientCommentId: 'dev-1-note-1' };
    const a = await tech.req('POST', `/jobs/${jobId}/comments`, body);
    const b = await tech.req('POST', `/jobs/${jobId}/comments`, body);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().id).toBe(a.json().id);
    expect((await tech.req('POST', `/jobs/${contractorJobId}/comments`, body)).statusCode).toBe(409);
    const otherJob = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Other', location: point() })).json().id;
    expect((await dispatcher.req('POST', `/jobs/${otherJob}/comments`, { body: 'x', clientCommentId: 'shared-id' })).statusCode).toBe(201);
    expect((await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'x', clientCommentId: 'shared-id' })).statusCode).toBe(409);

    const k = { 'idempotency-key': 'note-key-1' };
    const c = await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'Once only' }, k);
    const d = await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'Once only' }, k);
    expect(d.headers['idempotent-replayed']).toBe('true');
    expect(d.json().id).toBe(c.json().id);
    expect((await notes(dispatcher)).filter((n) => n.body === 'Once only')).toHaveLength(1);
  });

  it('applies a sync addComment once and refuses jobs the device cannot see', async () => {
    const cmd = { id: 'cmd-note-1', type: 'addComment', jobId, payload: { body: 'Left a door hanger' } };
    const first = (await tech.req('POST', '/sync/commands', { commands: [cmd] })).json().results[0];
    expect(first).toMatchObject({ status: 'applied', duplicate: false, job: { id: jobId } });
    const again = (await tech.req('POST', '/sync/commands', { commands: [cmd] })).json().results[0];
    expect(again).toMatchObject({ status: 'applied', duplicate: true });
    // Sent online first with the same clientCommentId, then replayed under a new command id: still one note.
    const late = (await tech.req('POST', '/sync/commands', { commands: [{ ...cmd, id: 'cmd-note-2', payload: { body: 'Left a door hanger', clientCommentId: 'cmd-note-1' } }] })).json().results[0];
    expect(late).toMatchObject({ status: 'applied', warnings: ['comment_already_added'] });
    expect((await notes(tech)).filter((n) => n.body === 'Left a door hanger')).toHaveLength(1);

    const refused = (await rival.req('POST', '/sync/commands', { commands: [{ id: 'r1', type: 'addComment', jobId: contractorJobId, payload: { body: 'hi' } }] })).json().results[0];
    expect(refused).toMatchObject({ status: 'rejected', error: { status: 403 } });
    const notMine = (await otherTech.req('POST', '/sync/commands', { commands: [{ id: 'o1', type: 'addComment', jobId, payload: { body: 'hi' } }] })).json().results[0];
    expect(notMine).toMatchObject({ status: 'rejected', error: { status: 403, code: 'not_assigned' } });
    const office = (await tech.req('POST', '/sync/commands', { commands: [{ id: 't-office', type: 'addComment', jobId, payload: { body: 'x', visibility: 'office' } }] })).json().results[0];
    expect(office).toMatchObject({ status: 'rejected', error: { status: 403 } });
    const bad = (await tech.req('POST', '/sync/commands', { commands: [{ id: 't-bad', type: 'addComment', jobId, payload: { text: 'x' } }] })).json().results[0];
    expect(bad).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } });
  });

  it('includes visible notes in the sync bundle', async () => {
    const pulled = (await tech.req('GET', '/sync?cursor=0')).json();
    const bundle = pulled.jobs.find((b: { job: { id: string } }) => b.job.id === jobId);
    expect(bundle.comments.length).toBeGreaterThan(0);
    expect(bundle.comments.every((n: { visibility: string }) => n.visibility === 'everyone')).toBe(true);
    // A new note makes the job show up in the next incremental pull.
    await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'New gate code 9921' });
    const next = (await tech.req('GET', `/sync?cursor=${pulled.cursor}`)).json();
    const nb = next.jobs.find((b: { job: { id: string } }) => b.job.id === jobId);
    expect(nb.comments.at(-1).body).toBe('New gate code 9921');
  });

  it('lets the author edit within 15 minutes only', async () => {
    const note = (await tech.req('POST', `/jobs/${jobId}/comments`, { body: 'Splice case at pole 12' })).json();
    expect((await otherTech.req('PATCH', `/comments/${note.id}`, { body: 'hijack' })).statusCode).toBe(403);
    const edited = await tech.req('PATCH', `/comments/${note.id}`, { body: 'Splice case at pole 14' });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({ body: 'Splice case at pole 14' });
    expect(edited.json().editedAt).not.toBeNull();
    const { rows } = await env.db.query('SELECT edit_history FROM job_comments WHERE id = $1', [note.id]);
    expect(rows[0].edit_history[0].body).toBe('Splice case at pole 12');
    expect(await eventTypes(env.db, jobId)).toContain('comment.edited');

    await env.db.query(`UPDATE job_comments SET created_at = now() - interval '16 minutes' WHERE id = $1`, [note.id]);
    const late = await tech.req('PATCH', `/comments/${note.id}`, { body: 'too late' });
    expect(late.statusCode).toBe(403);
    expect(late.json().code).toBe('edit_window_closed');
  });

  it('soft-deletes: the note stays as "deleted", the event is emitted, the text is kept', async () => {
    const note = (await tech.req('POST', `/jobs/${jobId}/comments`, { body: 'Wrong job, sorry' })).json();
    expect((await dispatcher.req('DELETE', `/comments/${note.id}`)).statusCode).toBe(403);
    const del = await tech.req('DELETE', `/comments/${note.id}`);
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ id: note.id, body: null });
    expect(del.json().deletedAt).not.toBeNull();
    const listed = (await tech.req('GET', `/jobs/${jobId}/comments`)).json().items.find((n: { id: string }) => n.id === note.id);
    expect(listed).toMatchObject({ body: null });
    expect((await tech.req('PATCH', `/comments/${note.id}`, { body: 'x' })).statusCode).toBe(409);
    const { rows } = await env.db.query(`SELECT type, data FROM events WHERE type = 'comment.deleted' AND job_id = $1`, [jobId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].data.comment).toMatchObject({ id: note.id, jobId });
    expect((await env.db.query('SELECT body FROM job_comments WHERE id = $1', [note.id])).rows[0].body).toBe('Wrong job, sorry');
    // An admin may delete anyone's note; deleting twice is harmless.
    const other = (await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'Remove me' })).json();
    expect((await admin.req('DELETE', `/comments/${other.id}`)).statusCode).toBe(200);
    expect((await admin.req('DELETE', `/comments/${other.id}`)).statusCode).toBe(200);
    expect((await env.db.query(`SELECT 1 FROM events WHERE type = 'comment.deleted' AND job_id = $1`, [jobId])).rowCount).toBe(2);
  });

  it('alerts the booked crew for office notes and the stage department for field notes, never the author', async () => {
    await env.db.query('DELETE FROM notifications');
    await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'Customer asks you to call ahead' });
    const mine = await inbox(tech);
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]).toMatchObject({ jobId, jobNumber, message: `Dana Dispatch left a note on ${jobNumber}: Customer asks you to call ahead` });
    expect((await inbox(dispatcher)).items).toHaveLength(0);
    expect((await inbox(otherTech)).items).toHaveLength(0);
    expect((await inbox(contractor)).items).toHaveLength(0);

    // Office-only notes alert no one in the field.
    await dispatcher.req('POST', `/jobs/${jobId}/comments`, { body: 'Internal', visibility: 'office' });
    expect((await inbox(tech)).items).toHaveLength(1);

    // From the field: the current stage (Received) belongs to scheduling.
    await tech.req('POST', `/jobs/${jobId}/comments`, { body: 'Nobody home, left a card' });
    expect((await inbox(scheduler)).items.map((n: { message: string }) => n.message)).toEqual([`Toni Tech left a note on ${jobNumber}: Nobody home, left a card`]);
    expect((await inbox(tech)).items).toHaveLength(1);
  });

  it('documents the endpoints in OpenAPI', async () => {
    const spec = (await admin.req('GET', '/openapi.json')).json();
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/jobs/{id}/comments', '/comments/{id}']));
  });
});
