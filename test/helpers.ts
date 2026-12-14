import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import type { Role } from './workflow-def.js';

/**
 * The API test suite is black-box: every test talks HTTP to the Go binary (bin/fieldline, build it with
 * `npm run go:build`) and may read or seed the test database with SQL. Nothing here imports server code.
 */

export type Db = pg.Pool;
export const TEST_DB_URL = process.env.TEST_DATABASE_URL!;
const TOKEN_SECRET = 'test-secret-test-secret-test-secret-123';
/**
 * File storage for the test servers: the local back-end (a temporary folder per server) unless TEST_STORAGE=s3, which
 * runs the same suite against an S3-compatible server at TEST_S3_ENDPOINT (bucket TEST_S3_BUCKET).
 */
export const TEST_STORAGE: 'local' | 's3' = process.env.TEST_STORAGE === 's3' ? 's3' : 'local';
const STORAGE = {
  endpoint: process.env.TEST_S3_ENDPOINT!,
  region: 'us-east-1',
  bucket: process.env.TEST_S3_BUCKET ?? 'fieldline-test-attachments',
  accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? 'fieldline',
  secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? 'fieldline_dev_storage_password',
  forcePathStyle: true,
  presignSeconds: 300,
};
const REPO = path.resolve(import.meta.dirname, '..');
const BIN = path.join(REPO, 'bin', 'fieldline');
const run = promisify(execFile);

/** Every scope a client can be given (the `admin` default of `fieldline client create`). */
export const SCOPES = [
  'jobs:read', 'jobs:write', 'jobs:transition', 'events:read', 'webhooks:manage', 'admin:config', 'admin:clients', 'reports:read', 'integrations:manage',
];

/** Runs the CLI against the test database. */
async function cli(args: string[]): Promise<string> {
  const { stdout } = await run(BIN, args, { cwd: REPO, env: { PATH: process.env.PATH, DATABASE_URL: TEST_DB_URL } });
  return stdout;
}

/** Every table the migrations made, except bookkeeping ones, so new migrations need no edit here. */
async function appTables(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ t: string }>(
    `SELECT quote_ident(tablename) AS t FROM pg_tables
      WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations', 'spatial_ref_sys', 'outbox_relay_state')`);
  return rows.map((r) => r.t);
}

/** What the tests call, shaped like Fastify's inject(): a real HTTP request to the running server. */
export interface TestApp {
  /** http://127.0.0.1:<port>, for the absolute form of root-relative URLs the API returns (upload and download links). */
  baseUrl: string;
  inject: (opts: InjectOptions | string) => Promise<InjectResponse>;
  close: () => Promise<void>;
}

export interface TestEnv {
  app: TestApp;
  db: Db;
  close: () => Promise<void>;
}

/**
 * Fresh schema contents + seed for each test file, then the Go server. Refuses to run against a non-test database.
 * `seed: false` leaves the database empty, as on a first run (no starter set, no admin).
 */
export async function setupTestEnv(opts: { seed?: boolean } = {}): Promise<TestEnv> {
  if (!/\/fieldline_test(_\d+)?(\?|$)/.test(TEST_DB_URL)) throw new Error(`refusing to reset non-test database ${TEST_DB_URL}`);
  const db = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
  try {
    await cli(['migrate']);
    await db.query(`TRUNCATE ${(await appTables(db)).join(', ')} RESTART IDENTITY CASCADE`);
    await db.query('ALTER SEQUENCE job_number_seq RESTART');
    await db.query('UPDATE outbox_relay_state SET last_seq = 0');
    if (opts.seed !== false) await cli(['seed']);
    const server = await startServer();
    return { app: server.app, db, close: async () => { await server.stop(); await db.end(); } };
  } catch (err) {
    await db.end();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The Go server as a child process, behind an inject()-compatible shim
// ---------------------------------------------------------------------------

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

export interface InjectOptions {
  method?: string;
  url: string;
  payload?: unknown;
  headers?: Record<string, string | undefined>;
}

export interface InjectResponse {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[]>;
  body: string;
  payload: string;
  rawPayload: Buffer;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: () => any;
}

/** Sends a real HTTP request and answers like light-my-request: statusCode, lower-case headers, body, json(). */
async function httpInject(baseUrl: string, opts: InjectOptions | string): Promise<InjectResponse> {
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

/** Starts bin/fieldline serve and waits for /health. */
async function startServer(): Promise<{ app: TestApp; stop: () => Promise<void> }> {
  const port = await freePort();
  const filesDir = TEST_STORAGE === 'local' ? mkdtempSync(path.join(os.tmpdir(), 'fieldline-files-')) : null;
  const baseUrl = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(path.join(REPO, 'bin', 'fieldline'), ['serve'], {
    cwd: REPO,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: TEST_DB_URL,
      FIELDLINE_TOKEN_SECRET: TOKEN_SECRET,
      FIELDLINE_HOST: '127.0.0.1',
      FIELDLINE_PORT: String(port),
      FIELDLINE_RUN_WORKERS: 'false', // tests pump the workers by hand through the /_test hooks (test/workers.ts)
      FIELDLINE_TEST_HOOKS: '1',
      LOG_LEVEL: 'error',
      ...(filesDir
        ? { FIELDLINE_STORAGE: 'local', FIELDLINE_FILES_DIR: filesDir }
        : {
            FIELDLINE_STORAGE: 's3',
            S3_ENDPOINT: STORAGE.endpoint,
            S3_REGION: STORAGE.region,
            S3_BUCKET: STORAGE.bucket,
            S3_ACCESS_KEY_ID: STORAGE.accessKeyId,
            S3_SECRET_ACCESS_KEY: STORAGE.secretAccessKey,
            S3_FORCE_PATH_STYLE: String(STORAGE.forcePathStyle),
            S3_PRESIGN_SECONDS: String(STORAGE.presignSeconds),
          }),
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
    if (!alive) throw new Error(`bin/fieldline serve exited during startup (build it first: npm run go:build)\n${stderr}`);
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`bin/fieldline serve did not answer /health on ${baseUrl}\n${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const app: TestApp = {
    baseUrl,
    inject: (opts) => httpInject(baseUrl, opts),
    close: async () => stop(),
  };
  const stop = async () => {
    if (!alive) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
    if (filesDir) rmSync(filesDir, { recursive: true, force: true });
  };
  return { app, stop };
}

export interface Caller {
  /** The server's base URL, to resolve the root-relative links the API returns. */
  baseUrl: string;
  clientId: string;
  token: string;
  req: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<InjectResponse>;
}

/** Creates an API client and returns a helper that calls the API as it. */
export async function caller(
  env: TestEnv,
  role: Role,
  opts: { scopes?: string[]; orgId?: string; departments?: string[]; name?: string } = {},
): Promise<Caller> {
  const args = ['client', 'create', '--name', opts.name ?? `${role}-test`, '--role', role, '--scopes', (opts.scopes ?? SCOPES).join(',')];
  if (opts.orgId) args.push('--org', opts.orgId);
  if (opts.departments?.length) args.push('--departments', opts.departments.join(','));
  const created = JSON.parse(await cli(args)) as { client_id: string; client_secret: string };
  const client = { id: created.client_id };
  const secret = created.client_secret;
  const res = await env.app.inject({
    method: 'POST',
    url: '/oauth/token',
    payload: { grant_type: 'client_credentials', client_id: client.id, client_secret: secret },
  });
  if (res.statusCode !== 200) throw new Error(`token request failed: ${res.body}`);
  const token = res.json().access_token as string;
  return {
    baseUrl: env.app.baseUrl,
    clientId: client.id,
    token,
    req: (method, url, body, headers = {}) =>
      env.app.inject({ method, url, payload: body, headers: { authorization: `Bearer ${token}`, ...headers } }),
  };
}

/** Appends an event the way the server does, so the outbox relay and the change feed pick it up. */
export async function emitEvent(
  db: Db,
  e: { type: string; jobId: string; data?: Record<string, unknown> },
): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [727002]); // serializes event writers: seq order = commit order
    await client.query(
      `INSERT INTO events (id, type, subject, job_id, actor, request_id, data) VALUES ($1, $2, $3, $3, $4, NULL, $5)`,
      [`evt_${randomBytes(12).toString('hex')}`, e.type, e.jobId, { clientId: 'x', name: 'x', role: 'admin' }, e.data ?? {}],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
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

/** The API returns root-relative links for the server's own upload and download endpoints. */
export const absolute = (c: { baseUrl: string }, url: string): string => new URL(url, c.baseUrl).href;

/** Bytes that really are a file of that content type (the server checks the content), unique per call. */
export function sampleBytes(contentType = 'image/jpeg'): Buffer {
  const salt = `${Math.random()}`;
  const head: Record<string, Buffer> = {
    'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    'image/webp': Buffer.from('RIFF\0\0\0\0WEBP'),
    'image/gif': Buffer.from('GIF89a'),
    'image/tiff': Buffer.from([0x49, 0x49, 0x2a, 0x00]),
    'image/heic': Buffer.from('\0\0\0\x18ftypheic'),
    'image/heif': Buffer.from('\0\0\0\x18ftypmif1'),
    'application/pdf': Buffer.from('%PDF-1.4\n'),
    'application/zip': Buffer.from('PK\x03\x04'),
    'application/vnd.google-earth.kmz': Buffer.from('PK\x03\x04'),
    'application/msword': Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    'application/vnd.ms-excel': Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    'image/vnd.dwg': Buffer.from('AC1015'),
    'application/acad': Buffer.from('AC1015'),
  };
  if (contentType.includes('openxmlformats')) return Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from(`[Content_Types].xml ${salt}`)]);
  const h = head[contentType];
  if (h) return Buffer.concat([h, Buffer.from(` ${salt}`)]);
  return Buffer.from(`sample ${contentType} ${salt}\n`); // text/csv, text/plain, kml, dxf
}

/** Full three-step upload: start, PUT the bytes where the API says (S3 or the server itself), complete. */
export async function upload(
  c: Caller,
  jobId: string,
  opts: { kind?: string; filename?: string; contentType?: string; bytes?: Buffer; tags?: string[]; declaredSize?: number; allowPutFailure?: boolean } = {},
) {
  const bytes = opts.bytes ?? sampleBytes(opts.contentType);
  const start = await c.req('POST', `/jobs/${jobId}/attachments`, {
    kind: opts.kind ?? 'photo',
    filename: opts.filename ?? 'photo.jpg',
    contentType: opts.contentType ?? 'image/jpeg',
    sizeBytes: opts.declaredSize ?? bytes.length,
    tags: opts.tags,
  });
  if (start.statusCode !== 201) return { start, complete: undefined };
  const { attachment, upload } = start.json();
  const put = await fetch(absolute(c, upload.url), { method: 'PUT', headers: upload.headers, body: new Uint8Array(bytes) });
  if (!put.ok && !opts.allowPutFailure) throw new Error(`PUT to storage failed: ${put.status} ${await put.text()}`);
  if (!put.ok) return { start, put, complete: undefined, attachmentId: attachment.id as string };
  const complete = await c.req('POST', `/attachments/${attachment.id}/complete`);
  return { start, put, complete, attachmentId: attachment.id as string };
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
