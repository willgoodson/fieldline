import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestEnv, type TestEnv } from './helpers.js';

// The web pages have no build step, so a broken import in one shared module breaks every page
// silently. This checks that every page is served and every static import resolves.
const WEB = path.resolve(import.meta.dirname, '..', 'web');
const pages = readdirSync(WEB, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'shared').map((d) => d.name);

function modulesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return modulesUnder(p);
    return d.name.endsWith('.js') ? [p] : [];
  });
}

let env: TestEnv;
beforeAll(async () => { env = await setupTestEnv(); });
afterAll(async () => { await env.close(); });

describe('web pages', () => {
  it('serves / as a redirect to a page', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/' });
    expect([301, 302, 303, 307, 308]).toContain(res.statusCode);
    const target = res.headers.location as string;
    expect((await env.app.inject({ method: 'GET', url: target })).statusCode).toBe(200);
  });

  it.each(pages)('serves /%s/ and its scripts and styles', async (page) => {
    const res = await env.app.inject({ method: 'GET', url: `/${page}/` });
    expect(res.statusCode).toBe(200);
    const refs = [...res.body.matchAll(/(?:src|href)="(\/[^"#?]+)/g)].map((m) => m[1] ?? "");
    for (const ref of refs) {
      const r = await env.app.inject({ method: 'GET', url: ref });
      expect(r.statusCode, `${page} references ${ref}`).toBe(200);
    }
  });

  it('every static import in every web module resolves to a file', () => {
    const problems: string[] = [];
    for (const file of modulesUnder(WEB)) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/^\s*import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
        const spec = (m[1] ?? '').split('?')[0] ?? '';
        const target = spec.startsWith('/') ? path.join(WEB, spec) : path.resolve(path.dirname(file), spec);
        if (spec.startsWith('/vendor/')) continue;
        if (!existsSync(target)) problems.push(`${path.relative(WEB, file)} → ${m[1]}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
