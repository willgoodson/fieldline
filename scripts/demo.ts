import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { sign } from './lib/signing.js';

/**
 * Loads demo data into the DEV database through the public API of a running server (`bin/fieldline serve`, at JMS_URL,
 * default http://127.0.0.1:$JMS_PORT): a contractor org, crews, a dispatcher login, and ~14 jobs around Austin, TX,
 * some booked this week. Safe to re-run: jobs are upserted by demo external ids; crews/clients are reused.
 * Credentials go to .demo-credentials.json (git-ignored), never to stdout.
 * Needs bin/fieldline (npm run go:build) and DATABASE_URL; it migrates and seeds the database first.
 */
const run = promisify(execFile);
const BIN = 'bin/fieldline';
const BASE = process.env.JMS_URL ?? `http://127.0.0.1:${process.env.JMS_PORT ?? 57000}`;
const CREDS_FILE = process.env.DEMO_CREDENTIALS_FILE ?? '.demo-credentials.json';
const INTEG_FILE = process.env.DEMO_INTEGRATIONS_FILE ?? '.demo-integrations.json';
const SCOPES = [
  'jobs:read', 'jobs:write', 'jobs:transition', 'events:read', 'webhooks:manage', 'admin:config', 'admin:clients', 'reports:read', 'integrations:manage',
];
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
await run(BIN, ['migrate']);
await run(BIN, ['seed']);

/** A request to the running server, answering like Fastify's inject(): statusCode, body, json(). */
const app = {
  async inject(o: { method: string; url: string; payload?: unknown; headers?: Record<string, string> }) {
    const headers = { ...(o.headers ?? {}) };
    let body: string | undefined;
    if (o.payload !== undefined) {
      body = typeof o.payload === 'string' ? o.payload : JSON.stringify(o.payload);
      if (typeof o.payload !== 'string') headers['content-type'] ??= 'application/json';
    }
    const res = await fetch(BASE + o.url, { method: o.method, headers, body });
    const text = await res.text();
    return { statusCode: res.status, body: text, json: () => JSON.parse(text) };
  },
};
try {
  await app.inject({ method: 'GET', url: '/health' });
} catch {
  throw new Error(`no server answering at ${BASE}: start it first with bin/fieldline serve`);
}

let creds: Record<string, { client_id: string; client_secret: string }> = {};
try {
  creds = JSON.parse(await readFile(CREDS_FILE, 'utf8'));
} catch { /* first run */ }

async function client(key: string, role: string, scopes: string[], extra: { orgId?: string; departments?: string[] } = {}) {
  if (creds[key]) {
    const { rowCount } = await db.query('SELECT 1 FROM api_clients WHERE id = $1 AND active', [creds[key].client_id]);
    if (rowCount) return creds[key].client_id;
  }
  const args = ['client', 'create', '--name', key, '--role', role, '--scopes', scopes.join(',')];
  if (extra.orgId) args.push('--org', extra.orgId);
  if (extra.departments?.length) args.push('--departments', extra.departments.join(','));
  const created = JSON.parse((await run(BIN, args)).stdout) as { client_id: string; client_secret: string };
  creds[key] = { client_id: created.client_id, client_secret: created.client_secret };
  return created.client_id;
}

const adminId = await client('demo-admin', 'admin', [...SCOPES]);
// Keep the demo admin current as scopes are added in later phases.
await db.query('UPDATE api_clients SET scopes = $2 WHERE id = $1', [adminId, [...SCOPES]]);
const token = async (id: string) =>
  (await app.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'client_credentials', client_id: id, client_secret: Object.values(creds).find((c) => c.client_id === id)!.client_secret } })).json().access_token;
const adminToken = await token(adminId);
const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.inject({ method, url, payload: body, headers: { authorization: `Bearer ${adminToken}`, ...headers } });
  if (res.statusCode >= 400 && res.statusCode !== 409) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body}`);
  return res.statusCode === 204 ? null : res.json();
};

// Orgs and people
const orgs = (await call('GET', '/orgs')).items as { id: string; key: string }[];
const utility = orgs.find((o) => o.key === 'utility')!.id;
const lonestar = orgs.find((o) => o.key === 'lonestar-fiber')?.id ?? (await call('POST', '/orgs', { key: 'lonestar-fiber', name: 'Lonestar Fiber Contractors', kind: 'contractor' })).id;
await client('demo-dispatcher', 'dispatcher', ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read']);
const techs = [
  await client('demo-tech-ortiz', 'technician', ['jobs:read', 'jobs:write', 'jobs:transition'], { departments: ['field_ops'] }),
  await client('demo-tech-kim', 'technician', ['jobs:read', 'jobs:write', 'jobs:transition'], { departments: ['field_ops'] }),
  await client('demo-splicer-diaz', 'technician', ['jobs:read', 'jobs:write', 'jobs:transition'], { departments: ['splicing', 'field_ops'] }),
  await client('demo-lonestar-tech', 'contractor', ['jobs:read', 'jobs:write', 'jobs:transition'], { orgId: lonestar }),
];

// Crews
const existing = (await call('GET', '/crews')).items as { id: string; key: string }[];
async function crew(key: string, name: string, orgId: string, department: string, member: string) {
  const id = existing.find((c) => c.key === key)?.id ?? (await call('POST', '/crews', { key, name, orgId, department })).id;
  await call('PUT', `/crews/${id}/members/${member}`, { isLead: true });
  return id;
}
const crews = [
  await crew('fo-north', 'Field Ops North', utility, 'field_ops', techs[0]!),
  await crew('fo-south', 'Field Ops South', utility, 'field_ops', techs[1]!),
  await crew('splice-a', 'Splice Crew A', utility, 'splicing', techs[2]!),
  await crew('lonestar-1', 'Lonestar Crew 1', lonestar, 'field_ops', techs[3]!),
];

// Jobs around Austin
const streets = ['Oak St', 'Burnet Rd', 'Manor Rd', 'S Congress Ave', 'E Cesar Chavez St', 'Duval St', 'W 35th St', 'Airport Blvd', 'Slaughter Ln', 'Parmer Ln', 'Riverside Dr', 'Lamar Blvd'];
const monday = new Date();
monday.setHours(0, 0, 0, 0);
monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
let booked = 0;
for (let i = 0; i < streets.length; i++) {
  const lon = -97.7431 + (Math.sin(i * 1.7) * 0.09);
  const lat = 30.2672 + (Math.cos(i * 1.3) * 0.08);
  const job = await call('PUT', `/jobs/by-external-ref/bss/DEMO-SO-${1000 + i}`, {
    jobType: 'drop_install',
    title: `Drop install – ${100 + i * 7} ${streets[i]}`,
    priority: i % 5 === 0 ? 'high' : 'normal',
    location: { type: 'Point', coordinates: [Number(lon.toFixed(5)), Number(lat.toFixed(5))] },
    address: { line1: `${100 + i * 7} ${streets[i]}`, city: 'Austin', state: 'TX' },
    customData: { service_tier: i % 3 === 0 ? '2G' : '1G', install_method: i % 4 === 0 ? 'aerial' : 'underground' },
  });
  // Book the first 8 across this week (leave the rest in the queue).
  const assignments = (await call('GET', `/jobs/${job.id}/assignments`)).items;
  if (i < 8 && !assignments.length) {
    const day = new Date(monday.getTime() + (i % 5) * 86_400_000);
    day.setHours(i % 2 ? 13 : 8);
    const crewId = crews[i % 3 === 2 ? 3 : i % 2]!;
    await call('POST', `/jobs/${job.id}/assignments`, {
      crewId, windowStart: day.toISOString(), windowEnd: new Date(day.getTime() + 3 * 3_600_000).toISOString(), estimatedMinutes: 150,
    });
    booked++;
  }
}
await call('PUT', '/jobs/by-external-ref/noc/DEMO-ALARM-77', {
  jobType: 'fiber_cut', title: 'Fiber cut – FM 2222 span 14', priority: 'emergency',
  location: { type: 'LineString', coordinates: [[-97.795, 30.355], [-97.781, 30.362]] },
  customData: { noc_alarm_id: 'DEMO-ALARM-77', affected_customers: 412 },
});

// A build project, released to construction, with the bore given to the contractor.
const asClient = async (id: string) => {
  const t = await token(id);
  return async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method, url, payload: body, headers: { authorization: `Bearer ${t}`, ...headers } });
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body}`);
    return res.json();
  };
};
const project = await call('PUT', '/jobs/by-external-ref/pmo/DEMO-FTTH-12', {
  jobType: 'ftth_build', title: 'FTTH Phase 3 – Area 12 (Mueller)',
  location: { type: 'Polygon', coordinates: [[[-97.712, 30.295], [-97.695, 30.295], [-97.695, 30.31], [-97.712, 30.31], [-97.712, 30.295]]] },
  address: { line1: 'Mueller district', city: 'Austin', state: 'TX' },
  customData: { area: 'Area 12', homes_passed: 412, route_feet: 9800, budget_usd: 385000 },
});
if (project.stage.key === 'design') await call('POST', `/jobs/${project.id}/transitions`, { transition: 'submit_permits' });
const pjob = await call('GET', `/jobs/${project.id}?include=tasks`);
if (pjob.stage.key === 'permitting') {
  for (const t of pjob.tasks) if (t.status === 'open') await call('PATCH', `/tasks/${t.id}`, { status: 'done' }, { 'if-match': `"${t.version}"` });
  await call('POST', `/jobs/${project.id}/transitions`, { transition: 'release_construction' });
}
const children = (await call('GET', `/jobs?parentId=${project.id}&limit=20`)).items as { id: string; jobType: string; stage: { key: string } }[];
const bore = children.find((c) => c.jobType === 'underground_bore');
if (bore && bore.stage.key === 'planned') {
  const start = new Date(monday.getTime() + 2 * 86_400_000);
  start.setHours(7);
  await call('POST', `/jobs/${bore.id}/assignments`, { crewId: crews[3], windowStart: start.toISOString(), windowEnd: new Date(start.getTime() + 9 * 3_600_000).toISOString() });
  await call('POST', `/jobs/${bore.id}/transitions`, { transition: 'schedule' });
  const lonestarTech = await asClient(techs[3]!);
  await lonestarTech('POST', `/jobs/${bore.id}/forms`, {
    templateKey: 'site_safety', data: { crew_lead: 'D. Ruiz', ppe_worn: true, traffic_control: 'flagger', overhead_hazards: false, underground_marked: 'yes' },
  });
  await lonestarTech('POST', `/jobs/${bore.id}/transitions`, { transition: 'start_work' });
  const day = new Date().toISOString().slice(0, 10);
  await lonestarTech('POST', `/jobs/${bore.id}/usage`, { code: 'UNIT-BORE-FT', quantity: 220, workDate: day, crewId: crews[3], clientEntryId: 'demo-bore-1' });
  const labor = await lonestarTech('POST', `/jobs/${bore.id}/usage`, { code: 'LAB-FOREMAN', quantity: 9, workDate: day, crewId: crews[3], worker: 'D. Ruiz', clientEntryId: 'demo-bore-2' });
  await call('POST', `/usage/${labor.id}/review`, { decision: 'reject', note: 'Timesheet shows 7.5 h on site' });
}
await client('demo-construction-lead', 'department_lead', ['jobs:read', 'jobs:write', 'jobs:transition'], { departments: ['construction'] });

// Phase 4: integrations. Secrets go to .demo-integrations.json (git-ignored), read by scripts/mock-systems.ts.
const MOCK = `http://127.0.0.1:${process.env.MOCK_PORT ?? 57040}`;
let integ: { inbound: Record<string, string>; outbound: Record<string, string> } = { inbound: {}, outbound: {} };
try {
  integ = JSON.parse(await readFile(INTEG_FILE, 'utf8'));
} catch { /* first run */ }
for (const [key, name, config] of [
  ['bss', 'BSS service orders', {}],
  ['onecall', 'Texas 811 (mock)', {}],
  ['gis', 'GIS network model', {}],
] as const) {
  const out = await call('PUT', `/integrations/${key}`, { adapter: key, name, config });
  if (out.inboundSecret) integ.inbound[key] = out.inboundSecret;
  else if (!integ.inbound[key]) integ.inbound[key] = (await call('POST', `/integrations/${key}/rotate-secret`)).inboundSecret;
}
// Action targets that workflows send to: the mock 811 center, billing system and on-call pager.
const subs = (await call('GET', '/webhooks')).items as { id: string; name: string; targetKey: string | null }[];
// Earlier demo versions subscribed these by event type; workflows now send to them by key.
for (const s of subs.filter((x) => !x.targetKey && ['811 center (mock)', 'Billing (mock)'].includes(x.name))) await call('DELETE', `/webhooks/${s.id}`);
for (const [key, name, path, transform, transformConfig] of [
  ['onecall', '811 center (mock)', '/onecall', 'onecall.v1', { excavator: { company: 'Utility Field Ops', phone: '512-555-0100' } }],
  ['billing', 'Billing (mock)', '/billing', 'billing.v1', {}],
  ['oncall', 'On-call pager (mock)', '/alerts', 'alert.v1', { baseUrl: 'http://127.0.0.1:57000' }],
] as const) {
  const out = await call('PUT', `/action-targets/${key}`, { name, url: `${MOCK}${path}`, transform, transformConfig });
  if (out.secret) integ.outbound[key] = out.secret;
  else if (!integ.outbound[key]) {
    await call('DELETE', `/action-targets/${key}`);
    integ.outbound[key] = (await call('PUT', `/action-targets/${key}`, { name, url: `${MOCK}${path}`, transform, transformConfig })).secret;
  }
}
await writeFile(INTEG_FILE, JSON.stringify(integ, null, 2) + '\n', { mode: 0o600 });

const inbound = async (key: string, id: string, type: string, data: unknown) => {
  const body = JSON.stringify({ type, timestamp: new Date().toISOString(), data });
  const ts = Math.floor(Date.now() / 1000);
  const res = await app.inject({ method: 'POST', url: `/integrations/${key}/inbound`, payload: body,
    headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sign(integ.inbound[key]!, id, ts, body) } });
  return res.json();
};
// Two service orders from the BSS; the first is booked and sent for a locate (the mock 811 center answers if it is running).
const order = (n: number, line1: string, lon: number, lat: number, extra = {}) => ({
  orderId: `SO-DEMO-${n}`, orderType: 'install', accountId: `ACC-${n}`, serviceTier: '1g', installMethod: 'underground',
  address: { line1, city: 'Austin', state: 'TX', zip: '78702' }, location: { type: 'Point', coordinates: [lon, lat] }, ...extra,
});
const o1 = await inbound('bss', 'demo-bss-1001', 'service_order.created', order(1001, '2210 E 7th St', -97.7181, 30.2602));
await inbound('bss', 'demo-bss-1002', 'service_order.created', order(1002, '1805 Webberville Rd', -97.7094, 30.2697));
await inbound('bss', 'demo-bss-1003', 'service_order.created', { ...order(1003, '100 Main St', -97.74, 30.27), orderType: 'plan_change' });
await inbound('bss', 'demo-bss-1004', 'service_order.created', { ...order(1004, '17 Pine St', -97.73, 30.28), serviceTier: 5 });
const job1 = await call('GET', `/jobs/${o1.message.jobId}`);
if (job1.stage.key === 'received') {
  const start = new Date(monday.getTime() + 3 * 86_400_000);
  start.setHours(13);
  await call('PATCH', `/jobs/${job1.id}`, { customData: { scheduled_date: start.toISOString().slice(0, 10), appointment_window: 'pm' } }, { 'if-match': `"${job1.version}"` });
  await call('POST', `/jobs/${job1.id}/assignments`, { crewId: crews[1], windowStart: start.toISOString(), windowEnd: new Date(start.getTime() + 4 * 3_600_000).toISOString() });
  await call('POST', `/jobs/${job1.id}/transitions`, { transition: 'schedule' });
  await call('POST', `/jobs/${job1.id}/transitions`, { transition: 'request_locate' });
}
await inbound('gis', 'demo-gis-1', 'feature.updated', { layer: 'fdh', featureId: 'FDH-07', attributes: { ports: 288 } });

await writeFile(CREDS_FILE, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
console.log(`demo data ready: ${streets.length + 1} jobs, ${booked} new bookings, ${crews.length} crews`);
console.log('project FTTH Area 12 released to construction; bore given to Lonestar Crew 1');
console.log('BSS orders SO-DEMO-1001..1004 sent (one ignored, one failing for the replay demo); SO-DEMO-1001 is waiting on an 811 locate');
console.log('logins written to .demo-credentials.json: demo-dispatcher (board), demo-admin (workflows, operations), demo-lonestar-tech (contractor portal)');
console.log('run `npm run mock-systems` to play the 811 center and billing system on port 57040');
await db.end();
