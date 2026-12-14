import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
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
/** Parity mode: TEST_TARGET=go runs every test against the Go binary (bin/fieldline) instead of the TypeScript app. */
export const IS_GO = process.env.TEST_TARGET === 'go';
const TOKEN_SECRET = 'test-secret-test-secret-test-secret-123';
const STORAGE = {
  endpoint: process.env.TEST_S3_ENDPOINT!,
  region: 'us-east-1',
  bucket: process.env.TEST_S3_BUCKET ?? 'jms-test-attachments',
  accessKeyId: 'jms',
  secretAccessKey: 'jms_dev_storage_password',
  forcePathStyle: true,
  presignSeconds: 300,
};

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
  const storage = createObjectStore(STORAGE);
  await storage.ensureBucket();
  if (IS_GO) {
    let server: Awaited<ReturnType<typeof startGoServer>>;
    try {
      server = await startGoServer();
    } catch (err) {
      await db.end();
      throw err;
    }
    return { app: server.app, db, storage, close: async () => { await server.stop(); await db.end(); } };
  }
  const config = loadConfig({
    DATABASE_URL: TEST_DB_URL,
    JMS_TOKEN_SECRET: TOKEN_SECRET,
    JMS_PORT: '57000',
  });
  const app = await buildApp({ config, db, storage, logger: false });
  await app.ready();
  return { app, db, storage, close: async () => { await app.close(); await db.end(); } };
}

// ---------------------------------------------------------------------------
// Parity mode: the Go server as a child process, behind an inject()-compatible shim
// ---------------------------------------------------------------------------

const REPO = path.resolve(import.meta.dirname, '..');

/** First free port of TEST_PORT_BASE..+9 (test files run one at a time, so one is normally enough). */
async function freePort(): Promise<number> {
  const base = Number(process.env.TEST_PORT_BASE ?? 57300);
  if (!(base >= 57000 && base + 9 <= 57500)) throw new Error(`TEST_PORT_BASE must keep ports within 57000-57500, got ${base}`);
  for (let port = base; port < base + 10; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`no free port in ${base}-${base + 9}`);
}

interface InjectOptions {
  method?: string;
  url: string;
  payload?: unknown;
  headers?: Record<string, string | undefined>;
}

/** Sends a real HTTP request and answers like light-my-request: statusCode, lower-case headers, body, json(). */
async function httpInject(baseUrl: string, opts: InjectOptions | string) {
  const o: InjectOptions = typeof opts === 'string' ? { url: opts } : opts;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.headers ?? {})) if (v !== undefined) headers[k.toLowerCase()] = String(v);
  let body: string | Uint8Array | undefined;
  if (o.payload !== undefined && o.payload !== null) {
    if (typeof o.payload === 'string') body = o.payload;
    else if (o.payload instanceof Uint8Array) body = o.payload;
    else {
      body = JSON.stringify(o.payload);
      headers['content-type'] ??= 'application/json';
    }
  }
  const res = await fetch(baseUrl + o.url, { method: (o.method ?? 'GET').toUpperCase(), headers, body: body as BodyInit | undefined, redirect: 'manual' });
  const raw = Buffer.from(await res.arrayBuffer());
  const resHeaders: Record<string, string | string[]> = {};
  res.headers.forEach((v, k) => { resHeaders[k] = v; });
  const cookies = res.headers.getSetCookie();
  if (cookies.length) resHeaders['set-cookie'] = cookies;
  const text = raw.toString('utf8');
  return {
    statusCode: res.status,
    statusMessage: res.statusText,
    headers: resHeaders,
    body: text,
    payload: text,
    rawPayload: raw,
    json: () => JSON.parse(text),
  };
}

/** Spawned Go servers still running; killed when the test process exits, so a failed suite setup leaks nothing. */
const liveServers = new Set<ChildProcess>();
process.once('exit', () => { for (const c of liveServers) c.kill('SIGKILL'); });

/** Starts bin/fieldline serve (build it first: npm run go:build) and waits for /health. */
async function startGoServer(): Promise<{ app: FastifyInstance; stop: () => Promise<void> }> {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(path.join(REPO, 'bin', 'fieldline'), ['serve'], {
    cwd: REPO,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: TEST_DB_URL,
      JMS_TOKEN_SECRET: TOKEN_SECRET,
      JMS_HOST: '127.0.0.1',
      JMS_PORT: String(port),
      JMS_RUN_WORKERS: 'false', // the TypeScript test app runs no workers either; tests pump them via test/workers.ts
      JMS_TEST_HOOKS: '1',
      LOG_LEVEL: 'error',
      S3_ENDPOINT: STORAGE.endpoint,
      S3_REGION: STORAGE.region,
      S3_BUCKET: STORAGE.bucket,
      S3_ACCESS_KEY_ID: STORAGE.accessKeyId,
      S3_SECRET_ACCESS_KEY: STORAGE.secretAccessKey,
      S3_FORCE_PATH_STYLE: String(STORAGE.forcePathStyle),
      S3_PRESIGN_SECONDS: String(STORAGE.presignSeconds),
    },
  });
  liveServers.add(child);
  child.once('exit', () => liveServers.delete(child));
  let stderr = '';
  child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); process.stderr.write(d); });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  let alive = true;
  void exited.then(() => { alive = false; });
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (!alive) throw new Error(`bin/fieldline serve exited during startup (did you run npm run go:build?)\n${stderr}`);
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`bin/fieldline serve did not answer /health on ${baseUrl}\n${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const app = {
    inject: (opts: InjectOptions | string) => httpInject(baseUrl, opts),
    ready: async () => app,
    close: async () => stop(),
    listen: async () => baseUrl,
    server: { address: () => ({ address: '127.0.0.1', port, family: 'IPv4' }) },
  };
  const stop = async () => {
    if (!alive) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
  };
  return { app: app as unknown as FastifyInstance, stop };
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
