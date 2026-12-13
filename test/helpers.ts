import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool, type Db } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seedFiber } from '../src/seed/fiber.js';
import { createClient } from '../src/auth/clients.js';
import { SCOPES } from '../src/auth/principal.js';
import type { Role } from '../src/workflow/definition.js';
import { createObjectStore, type ObjectStore } from '../src/attachments/storage.js';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL!;

/** Every table the migrations made, except bookkeeping ones, so new migrations need no edit here. */
async function appTables(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ t: string }>(
    `SELECT quote_ident(tablename) AS t FROM pg_tables
      WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations', 'spatial_ref_sys', 'outbox_relay_state')`);
  return rows.map((r) => r.t);
}

export interface TestEnv {
  app: FastifyInstance;
  db: Db;
  storage: ObjectStore;
  close: () => Promise<void>;
}

/** Fresh schema contents + seed for each test file. Refuses to run against a non-test database. */
export async function setupTestEnv(): Promise<TestEnv> {
  if (!/\/jms_test(_\d+)?(\?|$)/.test(TEST_DB_URL)) throw new Error(`refusing to reset non-test database ${TEST_DB_URL}`);
  const db = createPool(TEST_DB_URL);
  await migrate(db);
  await db.query(`TRUNCATE ${(await appTables(db)).join(', ')} RESTART IDENTITY CASCADE`);
  await db.query('ALTER SEQUENCE job_number_seq RESTART');
  await db.query('UPDATE outbox_relay_state SET last_seq = 0');
  await seedFiber(db);
  const config = loadConfig({
    DATABASE_URL: TEST_DB_URL,
    JMS_TOKEN_SECRET: 'test-secret-test-secret-test-secret-123',
    JMS_PORT: '57000',
  });
  const storage = createObjectStore({
    endpoint: process.env.TEST_S3_ENDPOINT!,
    region: 'us-east-1',
    bucket: process.env.TEST_S3_BUCKET ?? 'jms-test-attachments',
    accessKeyId: 'jms',
    secretAccessKey: 'jms_dev_storage_password',
    forcePathStyle: true,
    presignSeconds: 300,
  });
  await storage.ensureBucket();
  const app = await buildApp({ config, db, storage, logger: false });
  await app.ready();
  return { app, db, storage, close: async () => { await app.close(); await db.end(); } };
}

export interface Caller {
  clientId: string;
  token: string;
  req: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
}

/** Creates an API client and returns a helper that calls the API as it. */
export async function caller(
  env: TestEnv,
  role: Role,
  opts: { scopes?: string[]; orgId?: string; departments?: string[]; name?: string } = {},
): Promise<Caller> {
  const { client, secret } = await createClient(env.db, {
    name: opts.name ?? `${role}-test`,
    role,
    scopes: opts.scopes ?? [...SCOPES],
    orgId: opts.orgId ?? null,
    departments: opts.departments ?? [],
  });
  const res = await env.app.inject({
    method: 'POST',
    url: '/oauth/token',
    payload: { grant_type: 'client_credentials', client_id: client.id, client_secret: secret },
  });
  if (res.statusCode !== 200) throw new Error(`token request failed: ${res.body}`);
  const token = res.json().access_token as string;
  return {
    clientId: client.id,
    token,
    req: (method, url, body, headers = {}) =>
      env.app.inject({ method: method as never, url, payload: body as never, headers: { authorization: `Bearer ${token}`, ...headers } }),
  };
}

export const point = (lon = -97.74, lat = 30.27) => ({ type: 'Point', coordinates: [lon, lat] });

export async function orgId(db: Db, key: string, kind: 'internal' | 'contractor' = 'contractor'): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO orgs (id, key, name, kind) VALUES ('org_' || $1, $1, $1, $2)
     ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [key, kind],
  );
  return rows[0].id;
}

export async function eventTypes(db: Db, jobId: string): Promise<string[]> {
  const { rows } = await db.query('SELECT type FROM events WHERE job_id = $1 ORDER BY seq', [jobId]);
  return rows.map((r) => r.type);
}

/** Full three-step upload: start (presign), PUT the bytes to storage, complete. */
export async function upload(
  c: Caller,
  jobId: string,
  opts: { kind?: string; filename?: string; contentType?: string; bytes?: Buffer; tags?: string[]; declaredSize?: number } = {},
) {
  const bytes = opts.bytes ?? Buffer.from(`fake-jpeg-${Math.random()}`);
  const start = await c.req('POST', `/jobs/${jobId}/attachments`, {
    kind: opts.kind ?? 'photo',
    filename: opts.filename ?? 'photo.jpg',
    contentType: opts.contentType ?? 'image/jpeg',
    sizeBytes: opts.declaredSize ?? bytes.length,
    tags: opts.tags,
  });
  if (start.statusCode !== 201) return { start, complete: undefined };
  const { attachment, upload } = start.json();
  const put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: new Uint8Array(bytes) });
  if (!put.ok) throw new Error(`PUT to storage failed: ${put.status} ${await put.text()}`);
  const complete = await c.req('POST', `/attachments/${attachment.id}/complete`);
  return { start, complete, attachmentId: attachment.id as string };
}

export async function makeCrew(env: TestEnv, admin: Caller, key: string, orgIdValue: string, members: string[] = [], department = 'field_ops') {
  const crew = (await admin.req('POST', '/crews', { key, name: key, orgId: orgIdValue, department })).json();
  for (const m of members) await admin.req('PUT', `/crews/${crew.id}/members/${m}`, { isLead: false });
  return crew.id as string;
}

export const slot = (hoursFromNow = 24, lengthHours = 3) => {
  const start = new Date(Date.now() + hoursFromNow * 3_600_000);
  return { windowStart: start.toISOString(), windowEnd: new Date(start.getTime() + lengthHours * 3_600_000).toISOString() };
};
