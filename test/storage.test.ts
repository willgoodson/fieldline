import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { absolute, caller, point, sampleBytes, setupTestEnv, upload, type Caller, type TestEnv } from './helpers.js';

/**
 * File storage: the attachments flow on the default local back-end (and, in the same file, FTP and S3 when those
 * test servers are available), switching between back-ends, the connection test and masked credentials.
 */

const run = promisify(execFile);
const REPO = path.resolve(import.meta.dirname, '..');
const FTP = { port: 57345, passive: '57346-57349', user: 'fieldline', password: 'ftp-test-password-7731' };
const S3 = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? 'http://127.0.0.1:57020',
  bucket: process.env.TEST_S3_BUCKET ?? 'fieldline-test-5',
  accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? 'fieldline',
  secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? 'fieldline_dev_storage_password',
};
/** S3 tests need the dev object store; without it they are skipped (the local and FTP tests do not). */
const s3Up = await fetch(S3.endpoint, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);

describe('file storage', () => {
  let env: TestEnv;
  let admin: Caller, tech: Caller, dispatcher: Caller;
  let jobId: string;
  let ftpd: ChildProcess | undefined;
  let tmp: string;

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    tech = await caller(env, 'technician', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'], departments: ['field_ops'], name: 'tech' });
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] });

    jobId = (await dispatcher.req('POST', '/jobs', { jobType: 'drop_install', title: 'Storage test', location: point() })).json().id;
    tmp = mkdtempSync(path.join(os.tmpdir(), 'fieldline-ftp-'));
  });
  afterAll(async () => {
    ftpd?.kill('SIGTERM');
    await env.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function startFtp() {
    if (ftpd) return;
    const bin = path.join(tmp, 'testftpd');
    await run('go', ['build', '-o', bin, './internal/storage/testftpd'], { cwd: REPO });
    const root = path.join(tmp, 'ftp-root');
    await run('mkdir', ['-p', root]);
    ftpd = spawn(bin, [root, String(FTP.port), FTP.passive, FTP.user, FTP.password], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve, reject) => {
      ftpd!.stdout!.on('data', (d: Buffer) => { if (d.toString().includes('ready')) resolve(); });
      ftpd!.once('exit', (code) => reject(new Error(`testftpd exited with ${code}`)));
    });
  }

  const settings = async () => (await admin.req('GET', '/admin/storage')).json();
  const download = async (id: string) => {
    const meta = (await tech.req('GET', `/attachments/${id}`)).json();
    return fetch(absolute(tech, meta.downloadUrl));
  };
  const putSettings = (body: unknown) => admin.req('PUT', '/admin/storage', body);
  const ftpSettings = { host: '127.0.0.1', port: FTP.port, user: FTP.user, password: FTP.password, dir: '/fieldline-test', tls: 'none' };
  const s3Settings = { endpoint: S3.endpoint, bucket: S3.bucket, region: 'us-east-1', accessKeyId: S3.accessKeyId, secretAccessKey: S3.secretAccessKey, forcePathStyle: true };

  describe('the local back-end (the default)', () => {
    it('is on by default with no S3 settings', async () => {
      const s = await settings();
      expect(s.active).toBe(process.env.TEST_STORAGE === 's3' ? 's3' : 'local');
    });

    it('starts an upload on the server itself, then complete, list, download and delete', async () => {
      if ((await settings()).active !== 'local') return;
      const bytes = sampleBytes('image/jpeg');
      const start = await tech.req('POST', `/jobs/${jobId}/attachments`, { kind: 'photo', filename: 'nid photo.jpg', contentType: 'image/jpeg', sizeBytes: bytes.length, tags: ['nid'] });
      expect(start.statusCode).toBe(201);
      const { attachment, upload: up } = start.json();
      expect(up).toMatchObject({ via: 'server', method: 'PUT', headers: { 'content-type': 'image/jpeg' } });
      expect(up.url).toMatch(/^\/storage\/upload\/[\w-]+\.[\w-]+$/);

      // Not yet complete: nothing uploaded.
      expect((await tech.req('POST', `/attachments/${attachment.id}/complete`)).json().code).toBe('upload_missing');
      // The signed link needs no bearer token.
      const put = await fetch(absolute(tech, up.url), { method: 'PUT', headers: up.headers, body: new Uint8Array(bytes) });
      expect(put.status).toBe(204);
      const complete = await tech.req('POST', `/attachments/${attachment.id}/complete`);
      expect(complete.json()).toMatchObject({ status: 'stored', sizeBytes: bytes.length, filename: 'nid photo.jpg' });

      const listed = (await tech.req('GET', `/jobs/${jobId}/attachments`)).json().items;
      expect(listed.map((a: { id: string }) => a.id)).toContain(attachment.id);

      const got = await download(attachment.id);
      expect(got.status).toBe(200);
      expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);
      expect(got.headers.get('content-type')).toBe('image/jpeg');
      expect(got.headers.get('content-disposition')).toContain('filename="nid photo.jpg"');
      expect(got.headers.get('x-content-type-options')).toBe('nosniff');

      expect((await tech.req('DELETE', `/attachments/${attachment.id}`)).statusCode).toBe(204);
      const after = (await tech.req('GET', `/jobs/${jobId}/attachments`)).json().items;
      expect(after.map((a: { id: string }) => a.id)).not.toContain(attachment.id);
    });

    it('serves downloads only behind auth or a valid signed link', async () => {
      if ((await settings()).active !== 'local') return;
      const { attachmentId } = await upload(tech, jobId);
      // The API call that hands out the link needs sign-in and access to the job.
      expect((await env.app.inject({ method: 'GET', url: `/attachments/${attachmentId}` })).statusCode).toBe(401);
      expect((await env.app.inject({ method: 'GET', url: `/attachments/${attachmentId}/download` })).statusCode).toBe(401);
      const redirect = await tech.req('GET', `/attachments/${attachmentId}/download`);
      expect(redirect.statusCode).toBe(302);
      expect(redirect.headers.location).toMatch(/^\/storage\/download\//);
      expect((await fetch(absolute(tech, String(redirect.headers.location)))).status).toBe(200);

      const link = String((await tech.req('GET', `/attachments/${attachmentId}`)).json().downloadUrl);
      const bad = link.slice(0, -3) + 'AAA';
      expect((await env.app.inject({ method: 'GET', url: bad })).statusCode).toBe(403);
      expect((await env.app.inject({ method: 'GET', url: '/storage/download/not-a-token' })).statusCode).toBe(403);
      // A download link is not an upload link.
      const token = link.split('/').pop()!;
      expect((await env.app.inject({ method: 'PUT', url: `/storage/upload/${token}`, payload: new Uint8Array(sampleBytes()), headers: { 'content-type': 'image/jpeg' } })).statusCode).toBe(403);
    });

    it('stores and serves documents: PDF, DOCX, XLSX, CSV and plain text', async () => {
      if ((await settings()).active !== 'local') return;
      const docs = [
        ['application/pdf', 'permit.pdf'],
        ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'scope of work.docx'],
        ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'splice-map.xlsx'],
        ['text/csv', 'readings.csv'],
        ['text/plain', 'notes.txt'],
        ['image/heic', 'IMG_0001.HEIC'],
      ] as const;
      for (const [contentType, filename] of docs) {
        const bytes = sampleBytes(contentType);
        const up = await upload(tech, jobId, { kind: contentType === 'image/heic' ? 'photo' : 'document', filename, contentType, bytes });
        expect(up.complete?.statusCode, `${filename}: ${up.complete?.body}`).toBe(200);
        expect(up.complete!.json()).toMatchObject({ filename, contentType, sizeBytes: bytes.length, status: 'stored' });
        const got = await download(up.attachmentId!);
        expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);
        expect(got.headers.get('content-type')).toBe(contentType);
      }
      const names = (await tech.req('GET', `/jobs/${jobId}/attachments`, undefined)).json().items.map((a: { filename: string }) => a.filename);
      expect(names).toEqual(expect.arrayContaining(docs.map((d) => d[1])));
    });

    it('rejects types that are not accepted, content that is not what it claims, and wrong sizes', async () => {
      if ((await settings()).active !== 'local') return;
      const start = (body: object) => tech.req('POST', `/jobs/${jobId}/attachments`, { kind: 'document', filename: 'x', sizeBytes: 10, ...body });
      expect((await start({ contentType: 'application/x-msdownload', filename: 'x.exe' })).json().code).toBe('unsupported_content_type');
      expect((await start({ contentType: 'text/html', filename: 'x.html' })).json().code).toBe('unsupported_content_type');
      expect((await start({ kind: 'photo', contentType: 'application/pdf' })).json().code).toBe('unsupported_content_type'); // a photo must be an image
      // Each type has its own limit: 30 MB for a photo, 10 MB for CSV.
      expect((await start({ kind: 'photo', contentType: 'image/jpeg', sizeBytes: 31 * 1024 * 1024 })).json().code).toBe('too_large');
      expect((await start({ contentType: 'text/csv', sizeBytes: 11 * 1024 * 1024 })).json().code).toBe('too_large');

      // The bytes must match the declared type, whatever the file is called.
      const html = Buffer.from('<html><script>alert(1)</script></html>');
      const fakePdf = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', filename: 'invoice.pdf', bytes: html, allowPutFailure: true });
      expect(fakePdf.put!.status).toBe(422);
      expect((await fakePdf.put!.json()).code).toBe('content_mismatch');
      const fakeJpeg = await upload(tech, jobId, { contentType: 'image/jpeg', bytes: Buffer.from('MZ\x90\x00 not a photo'), allowPutFailure: true });
      expect((await fakeJpeg.put!.json()).code).toBe('content_mismatch');
      const bareZip = await upload(tech, jobId, { kind: 'document', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: 'a.xlsx', bytes: Buffer.from('PK\x03\x04 nothing'), allowPutFailure: true });
      expect((await bareZip.put!.json()).code).toBe('content_mismatch');
      expect((await upload(tech, jobId, { contentType: 'image/jpeg', bytes: Buffer.alloc(0) })).start.statusCode).toBe(400); // empty files are refused up front

      // Declared size differs from what is sent (shorter and longer); nothing is stored.
      const short = await upload(tech, jobId, { declaredSize: 5000, allowPutFailure: true });
      expect((await short.put!.json()).code).toBe('size_mismatch');
      const long = await upload(tech, jobId, { declaredSize: 20, bytes: Buffer.concat([sampleBytes('image/jpeg'), Buffer.alloc(100)]), allowPutFailure: true });
      expect((await long.put!.json()).code).toBe('size_mismatch');
      const listed = (await tech.req('GET', `/jobs/${jobId}/attachments`)).json().items;
      expect(listed.every((a: { filename: string }) => !['invoice.pdf', 'a.xlsx'].includes(a.filename))).toBe(true);

      // The upload link was made for one content type.
      const s = (await start({ kind: 'photo', contentType: 'image/jpeg', sizeBytes: 12, filename: 'a.jpg' })).json();
      const wrong = await fetch(absolute(tech, s.upload.url), { method: 'PUT', headers: { 'content-type': 'application/pdf' }, body: new Uint8Array(sampleBytes('image/jpeg')) });
      expect(wrong.status).toBe(415);
    });

    it('does not let an upload link overwrite a stored file', async () => {
      if ((await settings()).active !== 'local') return;
      const bytes = sampleBytes('image/jpeg');
      const done = await upload(tech, jobId, { bytes });
      const { upload: up } = done.start.json();
      const replay = await fetch(absolute(tech, up.url), { method: 'PUT', headers: up.headers, body: new Uint8Array(sampleBytes('image/jpeg')) });
      expect(replay.status).toBe(409);
      expect(Buffer.from(await (await download(done.attachmentId!)).arrayBuffer()).equals(bytes)).toBe(true);
    });

    it('keeps access rules: other people cannot start or complete someone else\'s upload', async () => {
      if ((await settings()).active !== 'local') return;
      const start = (await tech.req('POST', `/jobs/${jobId}/attachments`, { kind: 'photo', filename: 'a.jpg', contentType: 'image/jpeg', sizeBytes: 20 })).json();
      const other = await caller(env, 'technician', { scopes: ['jobs:read', 'jobs:write'], departments: ['field_ops'], name: 'other-tech' });
      const res = await other.req('POST', `/attachments/${start.attachment.id}/complete`);
      expect([403, 404]).toContain(res.statusCode);
    });
  });

  describe('the storage settings API', () => {
    it('needs admin:config', async () => {
      expect((await tech.req('GET', '/admin/storage')).statusCode).toBe(403);
      expect((await dispatcher.req('PUT', '/admin/storage', { active: 'local' })).statusCode).toBe(403);
      expect((await tech.req('POST', '/admin/storage/test', { backend: 'local' })).statusCode).toBe(403);
      expect((await env.app.inject({ method: 'GET', url: '/admin/storage' })).statusCode).toBe(401);
    });

    it('shows every back-end with credentials masked, never the stored secret', async () => {
      await putSettings({ active: 'local' }); // (when the suite runs against S3, editing the active back-end would test it)
      const saved = await putSettings({ s3: { endpoint: 'http://127.0.0.1:57348', bucket: 'fieldline-test-5', accessKeyId: 'AKIAEXAMPLEKEY1234', secretAccessKey: 'super-secret-value-9981' } });
      expect(saved.statusCode, saved.body).toBe(200);
      const s = saved.json();
      expect(s.s3).toMatchObject({ endpoint: 'http://127.0.0.1:57348', bucket: 'fieldline-test-5', accessKeyId: '********', secretAccessKey: '********', configured: true });
      expect(s.ftp.password).toBe('');
      for (const body of [saved.body, (await admin.req('GET', '/admin/storage')).body]) {
        expect(body).not.toContain('super-secret-value-9981');
        expect(body).not.toContain('AKIAEXAMPLEKEY1234');
      }
      // At rest the credentials are encrypted.
      const row = (await env.db.query('SELECT configs::text AS c FROM file_storage_settings')).rows[0].c as string;
      expect(row).toContain('enc:v1:');
      expect(row).not.toContain('super-secret-value-9981');
      expect(row).not.toContain('AKIAEXAMPLEKEY1234');
      // Saving the masked form back keeps the stored credentials; "" clears one.
      expect((await putSettings({ s3: { ...Object.fromEntries(Object.entries(s.s3).filter(([k]) => k !== 'configured')), region: 'eu-west-1' } })).json().s3).toMatchObject({ region: 'eu-west-1', secretAccessKey: '********' });
      expect((await putSettings({ s3: { secretAccessKey: '' } })).json().s3.secretAccessKey).toBe('');
      expect((await putSettings({ s3: { bogus: 1 } })).statusCode).toBe(400);
    });

    it('tests a connection: write, read back, delete; and reports failures without leaking credentials', async () => {
      const local = await admin.req('POST', '/admin/storage/test', { backend: 'local' });
      expect(local.json()).toMatchObject({ ok: true, backend: 'local' });

      const bad = await admin.req('POST', '/admin/storage/test', { backend: 's3', config: { endpoint: 'http://127.0.0.1:57348', bucket: 'nope', accessKeyId: 'AKIAEXAMPLEKEY1234', secretAccessKey: 'super-secret-value-9981' } });
      expect(bad.statusCode).toBe(200);
      expect(bad.json().ok).toBe(false);
      expect(bad.json().message).not.toContain('super-secret-value-9981');

      await startFtp();
      const wrongPw = await admin.req('POST', '/admin/storage/test', { backend: 'ftp', config: { ...ftpSettings, password: 'wrong-password' } });
      expect(wrongPw.json()).toMatchObject({ ok: false, backend: 'ftp' });
      expect(wrongPw.body).not.toContain('wrong-password');
      const okFtp = await admin.req('POST', '/admin/storage/test', { backend: 'ftp', config: ftpSettings });
      expect(okFtp.json(), okFtp.body).toMatchObject({ ok: true });
      expect((await admin.req('POST', '/admin/storage/test', { backend: 'tape' })).statusCode).toBe(400);
    });

    it('will not send a saved FTP password to a different server', async () => {
      await putSettings({ active: 'local', ftp: ftpSettings });
      const moved = await admin.req('POST', '/admin/storage/test', { backend: 'ftp', config: { host: '127.0.0.2', password: '********' } });
      expect(moved.json().code).toBe('password_required');
      expect((await putSettings({ ftp: { tls: 'explicit' } })).json().code).toBe('password_required');
    });

    it('refuses to switch to a back-end that fails its test, and keeps the old one', async () => {
      const before = (await settings()).active;
      const res = await putSettings({ active: 'ftp', ftp: { ...ftpSettings, password: 'wrong-password' } });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('storage_test_failed');
      expect(res.body).not.toContain('wrong-password');
      expect((await settings()).active).toBe(before);
    });
  });

  describe('switching back-ends', () => {
    const fetchBytes = async (id: string) => Buffer.from(await (await download(id)).arrayBuffer());

    it('moves new files to FTP while files stored earlier stay readable, then back', async () => {
      await startFtp();
      const first = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', filename: 'before.pdf' });
      const firstBytes = await fetchBytes(first.attachmentId!);
      const firstBackend = (await env.db.query('SELECT storage_backend FROM attachments WHERE id = $1', [first.attachmentId])).rows[0].storage_backend;

      const sw = await putSettings({ active: 'ftp', ftp: ftpSettings });
      expect(sw.statusCode, sw.body).toBe(200);
      expect(sw.json()).toMatchObject({ active: 'ftp', ftp: { password: '********', host: '127.0.0.1' } });

      const viaFtp = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', filename: 'on-ftp.pdf' });
      expect(viaFtp.start.json().upload.via).toBe('server');
      expect(viaFtp.complete?.statusCode).toBe(200);
      const ftpBytes = sampleBytes('application/pdf');
      const ftpDoc = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', filename: 'ftp-bytes.pdf', bytes: ftpBytes });
      expect((await fetchBytes(ftpDoc.attachmentId!)).equals(ftpBytes)).toBe(true);
      expect((await env.db.query('SELECT storage_backend FROM attachments WHERE id = $1', [ftpDoc.attachmentId])).rows[0].storage_backend).toBe('ftp');
      // The older file still comes from the back-end that holds it.
      expect((await fetchBytes(first.attachmentId!)).equals(firstBytes)).toBe(true);
      expect((await env.db.query('SELECT storage_backend FROM attachments WHERE id = $1', [first.attachmentId])).rows[0].storage_backend).toBe(firstBackend);
      // A wrong-content upload is refused over FTP too.
      const fake = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', bytes: Buffer.from('<html>'), allowPutFailure: true });
      expect((await fake.put!.json()).code).toBe('content_mismatch');

      expect((await putSettings({ active: 'local' })).json().active).toBe('local');
      const back = await upload(tech, jobId, { kind: 'document', contentType: 'text/csv', filename: 'local-again.csv' });
      expect(back.complete?.statusCode).toBe(200);
      expect((await fetchBytes(ftpDoc.attachmentId!)).equals(ftpBytes)).toBe(true); // still on FTP, still readable
    });

    it.skipIf(!s3Up)('moves new files to S3 with presigned URLs; files elsewhere stay readable', async () => {
      const local = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', filename: 'pre-s3.pdf' });
      const sw = await putSettings({ active: 's3', s3: s3Settings });
      expect(sw.statusCode, sw.body).toBe(200);
      const viaS3 = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', filename: 'on-s3.pdf' });
      expect(viaS3.start.json().upload).toMatchObject({ via: 'storage' });
      expect(viaS3.start.json().upload.url).toMatch(/^http:\/\/127\.0\.0\.1:57020\//);
      expect(viaS3.complete?.statusCode).toBe(200);
      expect((await fetchBytes(viaS3.attachmentId!)).length).toBeGreaterThan(0);
      expect((await tech.req('GET', `/attachments/${viaS3.attachmentId}/download`)).statusCode).toBe(302);
      expect((await fetchBytes(local.attachmentId!)).length).toBeGreaterThan(0);
      // Bytes that are not a PDF go to the bucket fine but are refused when the upload is completed.
      const fake = await upload(tech, jobId, { kind: 'document', contentType: 'application/pdf', bytes: Buffer.from('<html>no</html>') });
      expect(fake.complete?.json().code).toBe('content_mismatch');
      expect((await putSettings({ active: 'local' })).json().active).toBe('local');
    });

    it('survives a restart of the settings reload: a second admin call sees the same state', async () => {
      const s = await settings();
      expect(s.active).toBe('local');
      expect(s.local.dir).toBeTruthy();
      expect(s.limits.length).toBeGreaterThan(10);
    });
  });
});
