import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestEnv, type TestEnv } from './helpers.js';

// The pages are the Vue frontend's build, embedded in the binary. This checks that every page the frontend defines
// is served, and that every script, style and icon its HTML references is served too (a stale or partial build
// would break pages silently).
const FRONTEND = path.resolve(import.meta.dirname, '..', 'frontend');
const pages = readdirSync(FRONTEND, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(path.join(FRONTEND, d.name, 'index.html')))
  .map((d) => d.name);

let env: TestEnv;
beforeAll(async () => { env = await setupTestEnv(); });
afterAll(async () => { await env.close(); });

describe('web pages', () => {
  it('finds the frontend pages', () => {
    expect(pages.length).toBeGreaterThanOrEqual(7);
  });

  it('serves / as a redirect to a page', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/' });
    expect([301, 302, 303, 307, 308]).toContain(res.statusCode);
    const target = res.headers.location as string;
    expect((await env.app.inject({ method: 'GET', url: target })).statusCode).toBe(200);
  });

  it.each(pages)('serves /%s/ and its scripts and styles', async (page) => {
    const res = await env.app.inject({ method: 'GET', url: `/${page}/` });
    expect(res.statusCode).toBe(200);
    const refs = [...res.body.matchAll(/(?:src|href)="(\/[^"#?]+)/g)].map((m) => m[1] ?? '');
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const r = await env.app.inject({ method: 'GET', url: ref });
      expect(r.statusCode, `${page} references ${ref}`).toBe(200);
    }
  });
});
