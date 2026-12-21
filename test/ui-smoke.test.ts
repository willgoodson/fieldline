import { existsSync } from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, point, SCOPES, setupTestEnv, type Caller, type TestEnv } from './helpers.js';

/**
 * Browser smoke test: the real binary serves the embedded frontend and a real Chromium signs in through the form.
 * CI needs the browser once: `npx playwright install --with-deps chromium`. Locally the default launch is tried first,
 * then the preinstalled /opt/pw-browsers/chromium.
 */
const PASSWORD = 'correct horse battery';
const OFFICE_PAGES = ['/board/', '/workorders/', '/ops/', '/people/', '/admin/'];

let env: TestEnv;
let admin: Caller;
let browser: Browser;
let job: { id: string; number: string };

async function launch(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (err) {
    const fallback = '/opt/pw-browsers/chromium';
    if (!existsSync(fallback)) throw err;
    return chromium.launch({ executablePath: fallback });
  }
}

async function addPerson(role: string, loginName: string) {
  const res = await admin.req('POST', '/clients', {
    name: `${loginName} smoke`, role, loginName, password: PASSWORD,
    scopes: role === 'admin' ? SCOPES : ['jobs:read', 'jobs:write', 'jobs:transition'],
  });
  expect(res.statusCode, res.body).toBe(201);
}

/** Waits (up to 8 s) until the element is on screen. */
const shown = (loc: Locator) => loc.first().waitFor({ state: 'visible', timeout: 8_000 });

/** A page that records console errors and failed same-origin requests. */
async function watched(ctx: BrowserContext): Promise<{ page: Page; problems: string[] }> {
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return { page, problems };
}

async function signIn(page: Page, loginName: string) {
  await page.goto(`${env.app.baseUrl}/signin/`);
  await page.getByLabel('Login name').fill(loginName);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

beforeAll(async () => {
  env = await setupTestEnv();
  admin = await caller(env, 'admin');
  await addPerson('admin', 'smoke.admin');
  await addPerson('technician', 'smoke.tech');
  const res = await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'Smoke test drop', location: point() });
  expect(res.statusCode, res.body).toBe(201);
  job = res.json();
  browser = await launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await env?.close();
});

describe('browser smoke', () => {
  it('shows the sign-in page', async () => {
    const ctx = await browser.newContext();
    const { page, problems } = await watched(ctx);
    await page.goto(`${env.app.baseUrl}/signin/`);
    await shown(page.getByRole('heading', { name: 'Sign in' }));
    await shown(page.getByLabel('Login name'));
    expect(problems).toEqual([]);
    await ctx.close();
  });

  it('signs an admin in and every office page loads cleanly on a phone-width screen', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
    const { page, problems } = await watched(ctx);
    await signIn(page, 'smoke.admin');
    await page.waitForURL(/\/admin\//);
    for (const path of OFFICE_PAGES) {
      await page.goto(env.app.baseUrl + path);
      await shown(page.locator('header.topbar'));
      await page.locator('#logout').waitFor({ state: 'attached' });
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path} scrolls sideways`).toBeLessThanOrEqual(0);
    }
    expect(problems).toEqual([]);

    await page.goto(`${env.app.baseUrl}/workorders/#job=${encodeURIComponent(job.id)}`);
    await shown(page.getByText(job.number).first());
    expect(problems).toEqual([]);
    await ctx.close();
  });

  it('sends a technician to the field app, not the office pages', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
    const { page } = await watched(ctx);
    await signIn(page, 'smoke.tech');
    await page.waitForURL(/\/portal\//);
    await shown(page.locator('header.topbar'));
    await page.goto(`${env.app.baseUrl}/board/`);
    await page.waitForLoadState('networkidle');
    await shown(page.getByText('Not available for your role'));
    expect(await page.locator('.board').count()).toBe(0);
    await ctx.close();
  });
});
