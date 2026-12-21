import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';

describe('job import (POST /jobs/import)', () => {
  let env: TestEnv;
  let dispatcher: Caller, tech: Caller;

  const rows = () => [
    { system: 'crm', externalId: 'ORD-1', jobType: 'drop_install', title: 'Install at 12 Elm', description: 'Rear gate',
      priority: 'high', address: { line1: '12 Elm St', city: 'Austin' }, location: point(-97.74, 30.27),
      customData: { drop_length_ft: '120.5', service_tier: '1G' } },
    { system: 'crm', externalId: 'ORD-2', jobType: 'fiber_cut', title: 'Cut on 5th',
      customData: { fiber_count: '24', otdr_verified: 'yes' } },
  ];
  const byRef = async (system: string, externalId: string) =>
    (await env.db.query('SELECT j.* FROM jobs j JOIN job_external_refs r ON r.job_id = j.id WHERE r.system = $1 AND r.external_id = $2', [system, externalId])).rows[0];

  beforeAll(async () => {
    env = await setupTestEnv();
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write'], name: 'dispatch' });
    tech = await caller(env, 'technician', { scopes: ['jobs:read'], departments: ['field_ops'] });
  });
  afterAll(async () => { await env.close(); });

  it('checks every row on a dry run and keeps nothing', async () => {
    const seqBefore = (await env.db.query('SELECT last_value FROM job_number_seq')).rows[0].last_value;
    const res = await dispatcher.req('POST', '/jobs/import', { dryRun: true, rows: [
      ...rows(),
      { system: 'crm', externalId: 'ORD-3', jobType: 'drop_install', title: 'Bad', priority: 'urgent' },
      { system: 'crm', externalId: 'ORD-4', jobType: 'drop_install' },
      { system: 'crm', externalId: 'ORD-1', jobType: 'drop_install', title: 'Twice' },
      { system: 'crm', externalId: 'ORD-5', jobType: 'fiber_cut', title: 'Bad count', customData: { fiber_count: 'many' } },
      { system: 'CRM!', externalId: 'X', jobType: 'drop_install', title: 'Bad system' },
    ] });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out.dryRun).toBe(true);
    expect(out.summary).toEqual({ created: 2, updated: 0, unchanged: 0, failed: 5 });
    expect(out.results.map((r: { status: string }) => r.status)).toEqual(['created', 'created', 'failed', 'failed', 'failed', 'failed', 'failed']);
    expect(out.results[0]).toMatchObject({ row: 0, jobId: null, number: null });
    expect(out.results[2].error.title).toMatch(/priority 'urgent'/);
    expect(out.results[3].error.title).toMatch(/title is needed/);
    expect(out.results[4].error).toMatchObject({ code: 'duplicate_row' });
    expect(out.results[4].error.title).toMatch(/row 1/);
    expect(out.results[5].error.code).toBe('invalid_custom_data');
    expect(out.results[5].error.problems[0].path).toMatch(/fiber_count/);
    expect(out.results[6].error.title).toMatch(/external system/);
    expect(await byRef('crm', 'ORD-1')).toBeUndefined();
    // A preview does not use up job numbers.
    expect((await env.db.query('SELECT last_value FROM job_number_seq')).rows[0].last_value).toBe(seqBefore);
  });

  it('creates jobs, converting custom data to the job type schema', async () => {
    const out = (await dispatcher.req('POST', '/jobs/import', { rows: rows() })).json();
    expect(out.summary).toEqual({ created: 2, updated: 0, unchanged: 0, failed: 0 });
    expect(out.results[0].number).toMatch(/^JOB-\d{4}-\d{6}$/);
    const job = (await dispatcher.req('GET', `/jobs/${out.results[0].jobId}`)).json();
    expect(job).toMatchObject({ title: 'Install at 12 Elm', description: 'Rear gate', priority: 'high', address: { line1: '12 Elm St', city: 'Austin' },
      customData: { drop_length_ft: 120.5, service_tier: '1G' }, externalRefs: [{ system: 'crm', externalId: 'ORD-1' }] });
    expect(job.location.coordinates).toEqual([-97.74, 30.27]);
    const cut = (await dispatcher.req('GET', `/jobs/${out.results[1].jobId}`)).json();
    expect(cut.customData).toEqual({ fiber_count: 24, otdr_verified: true });
  });

  it('changes nothing when the same rows are imported again', async () => {
    const before = await byRef('crm', 'ORD-1');
    const out = (await dispatcher.req('POST', '/jobs/import', { rows: rows() })).json();
    expect(out.summary).toEqual({ created: 0, updated: 0, unchanged: 2, failed: 0 });
    expect(out.results[0].jobId).toBe(before.id);
    expect((await byRef('crm', 'ORD-1')).version).toBe(before.version);
  });

  it('updates only the fields a row has, and merges custom data', async () => {
    const before = await byRef('crm', 'ORD-1');
    const dry = (await dispatcher.req('POST', '/jobs/import', { dryRun: true, rows: [{ system: 'crm', externalId: 'ORD-1', title: 'Install at 12 Elm (rear)', customData: { ont_serial: 'ABCD1234' } }] })).json();
    expect(dry.results[0]).toMatchObject({ status: 'updated', jobId: before.id });
    expect((await byRef('crm', 'ORD-1')).title).toBe('Install at 12 Elm');

    const out = (await dispatcher.req('POST', '/jobs/import', { rows: [{ system: 'crm', externalId: 'ORD-1', title: 'Install at 12 Elm (rear)', address: { postcode: '78701' }, customData: { ont_serial: 'ABCD1234' } }] })).json();
    expect(out.results[0]).toMatchObject({ status: 'updated', jobId: before.id });
    const job = (await dispatcher.req('GET', `/jobs/${before.id}`)).json();
    expect(job).toMatchObject({ title: 'Install at 12 Elm (rear)', description: 'Rear gate', priority: 'high', address: { line1: '12 Elm St', city: 'Austin', postcode: '78701' },
      customData: { drop_length_ft: 120.5, service_tier: '1G', ont_serial: 'ABCD1234' } });
    expect(job.version).toBe(before.version + 1);
  });

  it('refuses a row whose job type does not match the linked job', async () => {
    const out = (await dispatcher.req('POST', '/jobs/import', { rows: [{ system: 'crm', externalId: 'ORD-2', jobType: 'drop_install', title: 'Cut on 5th' }] })).json();
    expect(out.results[0]).toMatchObject({ status: 'failed', error: { code: 'job_type_mismatch' } });
  });

  it('lets a finished job be imported again unchanged, but not changed', async () => {
    const cut = await byRef('crm', 'ORD-2');
    await env.db.query(`UPDATE jobs SET stage_category = 'done' WHERE id = $1`, [cut.id]);
    const same = (await dispatcher.req('POST', '/jobs/import', { rows: [rows()[1]] })).json();
    expect(same.results[0]).toMatchObject({ status: 'unchanged', jobId: cut.id });
    const changed = (await dispatcher.req('POST', '/jobs/import', { rows: [{ ...rows()[1], title: 'Cut on 6th' }] })).json();
    expect(changed.results[0]).toMatchObject({ status: 'failed', error: { code: 'job_closed' } });
  });

  it('updates an existing job by its number, links a ref to it, and never creates one', async () => {
    const made = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Made by hand', location: point() })).json();
    const imp = (rows: unknown[]) => dispatcher.req('POST', '/jobs/import', { rows }).then((r) => r.json());
    const first = await imp([{ number: made.number.toLowerCase(), title: 'Renamed by number', system: 'billing', externalId: 'B-77' }]);
    expect(first.results[0]).toMatchObject({ status: 'updated', jobId: made.id, number: made.number });
    expect((await byRef('billing', 'B-77')).id).toBe(made.id);
    expect((await dispatcher.req('GET', `/jobs/${made.id}`)).json().title).toBe('Renamed by number');
    // The same row again changes nothing; the ref is already this job's.
    expect((await imp([{ number: made.number, title: 'Renamed by number', system: 'billing', externalId: 'B-77' }])).results[0].status).toBe('unchanged');
    const bad = [];
    for (const row of [{ number: 'JOB-1999-999999', title: 'x' }, { number: made.number, jobType: 'fiber_cut' },
      { number: made.number, system: 'crm', externalId: 'ORD-1' }, { title: 'no key' }]) bad.push((await imp([row])).results[0]);
    expect((await imp([{ number: made.number }, { number: made.number }])).results[1].error.title).toBe('the same job number is on row 1 already');
    expect(bad.map((r: { error?: { title: string } }) => r.error?.title)).toEqual([
      expect.stringContaining('there is no job JOB-1999-999999'),
      expect.stringContaining("is a 'drop_install' job, not 'fiber_cut'"),
      expect.stringContaining('crm:ORD-1 is already linked to another job'),
      expect.stringContaining('no job number and no external id'),
    ]);
    // Dry runs and the tech (who cannot write) change nothing.
    expect((await dispatcher.req('POST', '/jobs/import', { dryRun: true, rows: [{ number: made.number, title: 'Dry' }] })).json().results[0].status).toBe('updated');
    expect((await dispatcher.req('GET', `/jobs/${made.id}`)).json().title).toBe('Renamed by number');
  });

  it('needs jobs:write and takes at most 200 rows at a time', async () => {
    expect((await tech.req('POST', '/jobs/import', { rows: rows() })).statusCode).toBe(403);
    const many = Array.from({ length: 201 }, (_, i) => ({ system: 'crm', externalId: `MANY-${i}`, jobType: 'drop_install', title: 'x' }));
    expect((await dispatcher.req('POST', '/jobs/import', { dryRun: true, rows: many })).statusCode).toBe(400);
  });
});
