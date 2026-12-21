import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { DROP_INSTALL_SCHEMA, FIBER_CUT_SCHEMA, FORM_TEMPLATES, FTTH_PROJECT_SCHEMA } from './seed.js';
// The field builder's pure half, shared with the admin page (the frontend's own module, not a copy).
import type { FieldKind } from '../frontend/src/pages/admin/fieldbuilder/fieldSchema.js';
import { changeType, keyFromLabel, modelToSchema, newField, problems, schemaToModel } from '../frontend/src/pages/admin/fieldbuilder/fieldSchema.js';

/** Builds a field the way the builder UI does: new field, label typed (key follows), settings filled in. */
function field(type: FieldKind, label: string, extra: Record<string, unknown> = {}) {
  return Object.assign(newField(type, label), extra);
}

describe('field builder: schema <-> fields', () => {
  it.each(FORM_TEMPLATES.map((t) => [t.key, t] as const))('round-trips the seeded %s form byte for byte', (_k, t) => {
    const out = modelToSchema(schemaToModel(t.schema, t.ui, { labels: 'ui' }));
    expect(JSON.stringify(out.schema)).toBe(JSON.stringify(t.schema));
    expect(JSON.stringify(out.ui)).toBe(JSON.stringify(t.ui));
  });

  it('reads the OTDR fibers array of objects as a table with typed columns', () => {
    const otdr = FORM_TEMPLATES.find((t) => t.key === 'otdr_test')!;
    const m = schemaToModel(otdr.schema, otdr.ui);
    const fibers = m.fields.find((f: { key: string }) => f.key === 'fibers');
    expect(fibers).toBeDefined();
    expect(fibers).toMatchObject({ type: 'rows', required: true, minItems: 1, label: 'Fibers tested' });
    expect(fibers!.columns!.map((c: { key: string; type: string; required: boolean }) => [c.key, c.type, c.required]))
      .toEqual([['fiber', 'integer', true], ['loss_db', 'number', true], ['length_m', 'number', false], ['pass', 'boolean', true]]);
    expect(m.fields[0]).toMatchObject({ key: 'wavelength_nm', type: 'choice', optionType: 'integer' });
  });

  it.each([['drop_install', DROP_INSTALL_SCHEMA], ['fiber_cut', FIBER_CUT_SCHEMA], ['ftth_build', FTTH_PROJECT_SCHEMA]] as const)(
    'round-trips the seeded %s job-type fields with no ui',
    (_k, schema) => {
      const out = modelToSchema(schemaToModel(schema, {}, { labels: 'title' }));
      expect(JSON.stringify(out.schema)).toBe(JSON.stringify(schema));
      expect(out.ui).toEqual({});
    },
  );

  it('keeps keywords and properties it cannot edit', () => {
    const schema = {
      type: 'object', additionalProperties: false, $comment: 'kept',
      properties: {
        serial: { type: 'string', pattern: '^[A-Z0-9]+$', default: 'X1', examples: ['AB12'] },
        tags: { type: 'array', items: { type: 'string' } },
        nested: { type: 'object', properties: { a: { type: 'string' } } },
        either: { anyOf: [{ type: 'string' }, { type: 'number' }], title: 'Either' },
      },
      required: ['tags'],
    };
    const m = schemaToModel(schema, {}, { labels: 'title' });
    expect(m.fields.map((f: { type: string }) => f.type)).toEqual(['text', 'other', 'other', 'other']);
    m.fields[0]!.label = 'Serial number'; // edit one field; the rest must survive untouched
    const out = modelToSchema(m).schema;
    expect(out).toEqual({ ...schema, properties: { ...schema.properties, serial: { ...schema.properties.serial, title: 'Serial number' } } });
  });

  it('writes new labels, long text and option labels where each page reads them', () => {
    const notes = field('textarea', 'Site notes');
    const cause = field('choice', 'Cause', { options: [{ value: 'dig_in', label: 'Dig-in' }, { value: 'other', label: '' }] });
    const form = modelToSchema({ ...schemaToModel({ type: 'object' }, {}, { labels: 'ui' }), fields: [notes, cause] });
    expect(form.schema.properties).toEqual({ site_notes: { type: 'string' }, cause: { enum: ['dig_in', 'other'] } });
    // "Site notes" is what fields.js shows for site_notes anyway, so no label is stored; the order is (jsonb drops it).
    expect(form.ui).toEqual({ order: ['site_notes', 'cause'], widgets: { site_notes: 'textarea' }, optionLabels: { cause: { dig_in: 'Dig-in' } } });

    const jt = modelToSchema({ ...schemaToModel({ type: 'object' }, {}, { labels: 'title' }), fields: [field('textarea', 'Notes from site', { key: 'site_notes' }), field('choice', 'Cause', { options: [{ value: 'dig_in', label: 'Dig-in' }] })] });
    expect(jt.schema.properties).toEqual({
      site_notes: { type: 'string', maxLength: 2000, title: 'Notes from site' },
      cause: { enum: ['dig_in'], 'x-labels': { dig_in: 'Dig-in' } },
    });
    expect(jt.ui).toEqual({});
  });

  it('derives keys from labels, reports problems, and drops type-only keywords on a type change', () => {
    expect(keyFromLabel('Loss (dB)')).toBe('loss_db');
    expect(keyFromLabel('2nd visit')).toBe('f_2nd_visit');
    expect(problems([field('text', 'A'), field('text', 'A'), field('choice', 'C'), field('rows', 'R', { columns: [] })])).toEqual([
      'A: the key "a" is used twice', 'C: add at least one option', 'R: add at least one column',
    ]);
    const t = changeType(field('text', 'Serial', { extra: { pattern: '^x', default: 'x', $comment: 'keep' } }), 'integer');
    expect(t).toMatchObject({ type: 'integer', key: 'serial', label: 'Serial', extra: { $comment: 'keep' } });
    expect(() => modelToSchema({ ...schemaToModel({ type: 'object' }), fields: [field('text', '')] })).toThrow(/give it a key/);
  });
});

describe('configuration API used by /admin and /ops', () => {
  let env: TestEnv;
  let admin: Caller;
  let dispatcher: Caller;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });
  });
  afterAll(async () => { await env.close(); });

  it('publishes a form built with the field builder and validates submissions against it', async () => {
    const fibers = field('rows', 'Fibers', {
      required: true, minItems: 1,
      columns: [field('integer', 'Fiber', { required: true, min: 1 }), field('number', 'Loss (dB)', { required: true }), field('boolean', 'Pass', { required: true })],
    });
    const model = {
      ...schemaToModel({ type: 'object', additionalProperties: false }, {}, { labels: 'ui' }),
      fields: [
        field('text', 'Inspector', { required: true }),
        field('choice', 'Pole class', { required: true, optionType: 'integer', options: [{ value: '1', label: '' }, { value: '2', label: '' }] }),
        field('date', 'Inspected on'),
        field('datetime', 'Finished at'),
        field('textarea', 'Notes', { help: 'Anything unusual' }),
        fibers,
      ],
    };
    const { schema, ui } = modelToSchema(model);
    const pub = await admin.req('POST', '/form-templates', { key: 'pole_check', name: 'Pole check', schema, ui });
    expect(pub.statusCode).toBe(201);
    expect(pub.json()).toMatchObject({ version: 1, schema: { required: ['inspector', 'pole_class', 'fibers'] } });

    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_cut', title: 'Pole check', location: point() })).json();
    const good = {
      inspector: 'Ana', pole_class: 2, inspected_on: '2026-12-11', finished_at: '2026-12-11T15:00:00Z', notes: 'ok',
      fibers: [{ fiber: 1, loss_db: 0.2, pass: true }],
    };
    expect((await dispatcher.req('POST', `/jobs/${job.id}/forms`, { templateKey: 'pole_check', data: good })).statusCode).toBe(201);
    for (const bad of [
      { ...good, pole_class: 3 },                         // not one of the options
      { ...good, fibers: [] },                            // minimum rows
      { ...good, fibers: [{ fiber: 1, loss_db: 0.2 }] }, // a required column
      { ...good, extra: 'x' },                            // additionalProperties: false
      { inspector: 'Ana', pole_class: 1 },                // a required field
    ]) {
      expect((await dispatcher.req('POST', `/jobs/${job.id}/forms`, { templateKey: 'pole_check', data: bad })).statusCode).toBe(422);
    }

    // Round trip of what the server stored.
    const stored = pub.json();
    expect(modelToSchema(schemaToModel(stored.schema, stored.ui))).toEqual({ schema: stored.schema, ui: stored.ui });
  });

  it('lists retired forms for admins only, and re-enables them', async () => {
    expect((await admin.req('PATCH', '/form-templates/site_safety', { active: false })).statusCode).toBe(204);
    const active = (await admin.req('GET', '/form-templates')).json().items.map((t: { key: string }) => t.key);
    expect(active).not.toContain('site_safety');
    const all = (await admin.req('GET', '/form-templates?includeRetired=true')).json().items;
    expect(all.find((t: { key: string }) => t.key === 'site_safety')).toMatchObject({ active: false });
    expect((await dispatcher.req('GET', '/form-templates?includeRetired=true')).statusCode).toBe(403);
    expect((await admin.req('PATCH', '/form-templates/site_safety', { active: true })).statusCode).toBe(204);
    expect((await admin.req('GET', '/form-templates')).json().items.map((t: { key: string }) => t.key)).toContain('site_safety');
  });

  it("refuses a usage code's unit change once entries use it, but allows renaming it", async () => {
    const put = (body: Record<string, unknown>) => admin.req('PUT', '/usage-codes/MAT-TEST-DUCT', { kind: 'material', name: 'Duct', unit: 'ft', active: true, ...body });
    expect((await put({})).statusCode).toBe(201);
    expect((await put({ unit: 'm' })).statusCode).toBe(200); // unused: free to change
    const job = (await dispatcher.req('POST', '/jobs', { jobType: 'fiber_cut', title: 'Duct job', location: point() })).json();
    const entry = await dispatcher.req('POST', `/jobs/${job.id}/usage`, { code: 'MAT-TEST-DUCT', quantity: 12, workDate: '2026-12-11' });
    expect(entry.statusCode).toBe(201);
    const refused = await put({ unit: 'ft' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'code_in_use' });
    expect((await put({ unit: 'm', kind: 'unit' })).statusCode).toBe(409);
    expect((await put({ unit: 'm', name: 'Duct (2 in)', active: false })).json()).toMatchObject({ name: 'Duct (2 in)', unit: 'm', active: false });
    expect((await dispatcher.req('PUT', '/usage-codes/MAT-TEST-DUCT', { kind: 'material', name: 'x', unit: 'm' })).statusCode).toBe(403);
  });

  it('creates, lists, edits and deletes action targets as admin; a dispatcher is refused', async () => {
    const created = await admin.req('PUT', '/action-targets/test_billing', { name: 'Billing', url: 'http://127.0.0.1:57189/billing', transform: 'billing.v1', transformConfig: { jobTypes: ['drop_install'] } });
    expect(created.statusCode).toBe(201);
    expect(created.json().secret).toMatch(/^whsec_/);
    const list = (await admin.req('GET', '/action-targets')).json().items;
    expect(list).toEqual([expect.objectContaining({ key: 'test_billing', transform: 'billing.v1', transformConfig: { jobTypes: ['drop_install'] }, active: true })]);

    const edited = await admin.req('PUT', '/action-targets/test_billing', { name: 'Billing (new)', url: 'http://127.0.0.1:57189/v2', transform: null, active: false });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({ secret: null, target: { name: 'Billing (new)', url: 'http://127.0.0.1:57189/v2', transform: null, active: false } });

    expect((await dispatcher.req('GET', '/action-targets')).statusCode).toBe(403);
    expect((await dispatcher.req('PUT', '/action-targets/x', { name: 'x', url: 'http://127.0.0.1:57189/' })).statusCode).toBe(403);
    expect((await dispatcher.req('DELETE', '/action-targets/test_billing')).statusCode).toBe(403);

    expect((await admin.req('DELETE', '/action-targets/test_billing')).statusCode).toBe(204);
    expect((await admin.req('DELETE', '/action-targets/test_billing')).statusCode).toBe(404);
    expect((await admin.req('GET', '/action-targets')).json().items).toEqual([]);
  });

  it('sets up an integration, switches it off and on, and rotates its secret', async () => {
    const created = await admin.req('PUT', '/integrations/test_gis', { adapter: 'gis', name: 'GIS', config: { system: 'gis' } });
    expect(created.statusCode).toBe(201);
    const first = created.json().inboundSecret;
    expect(first).toMatch(/^whsec_/);
    expect(created.json().integration.inboundUrl).toBe('/integrations/test_gis/inbound');
    const off = await admin.req('PUT', '/integrations/test_gis', { adapter: 'gis', name: 'GIS', active: false });
    expect(off.json()).toMatchObject({ created: false, inboundSecret: null, integration: { active: false, config: { preset: 'gis', settings: { system: 'gis', retiredHoldType: 'design_change' } } } });
    const rotated = (await admin.req('POST', '/integrations/test_gis/rotate-secret')).json().inboundSecret;
    expect(rotated).toMatch(/^whsec_/);
    expect(rotated).not.toBe(first);
    expect((await dispatcher.req('POST', '/integrations/test_gis/rotate-secret')).statusCode).toBe(403);
  });
});
