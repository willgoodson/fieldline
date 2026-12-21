// Screenshots Fieldline pages at desktop and phone sizes in light and dark, and reports simple layout problems.
//
//   BASE=http://127.0.0.1:57030 PAGES=/portal/,/board/ OUT=/path/to/shots node shoot.mjs
//   LOGIN=name:password  signs in through the shared sign-in card first (needs the API on :57000)
//   WAIT=#some-selector  waits for that element on each page before the screenshot
//
// It prints one line per screenshot: horizontal overflow (fails reflow on a phone), the number of tap targets under
// 24px (WCAG 2.5.8) and under 44px on the phone, and any console errors. Look at every image; the numbers only flag.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let pw;
try { pw = require('playwright'); } catch { pw = require('/opt/node-tools/node_modules/playwright'); }
const { chromium } = pw;

const base = process.env.BASE ?? 'http://127.0.0.1:57030';
const pages = (process.env.PAGES ?? '/signin/').split(',').filter(Boolean);
const out = process.env.OUT ?? '.';
const [loginName, password] = (process.env.LOGIN ?? '').split(':');
const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };

const browser = await chromium.launch();
for (const theme of ['light', 'dark']) {
  for (const [name, viewport] of Object.entries(sizes)) {
    const phone = name === 'phone';
    const ctx = await browser.newContext({ viewport, colorScheme: theme, isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 2 : 1 });
    await ctx.addInitScript((t) => localStorage.setItem('fieldline.theme', t), theme);
    const page = await ctx.newPage();
    let errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    for (const path of pages) {
      errors = [];
      await page.goto(base + path, { waitUntil: 'networkidle' });
      if (loginName && await page.locator('#login-form').isVisible().catch(() => false)) {
        await page.fill('#login-form input[name=username]', loginName);
        await page.fill('#login-form input[name=password]', password ?? '');
        await page.click('#login-form button[type=submit]');
        await page.waitForLoadState('networkidle');
      }
      if (process.env.WAIT) await page.waitForSelector(process.env.WAIT, { timeout: 10000 }).catch(() => {});
      const file = `${out}/${path.replace(/\W+/g, '_').replace(/^_|_$/g, '') || 'root'}-${name}-${theme}.png`;
      await page.screenshot({ path: file, fullPage: true });
      const report = await page.evaluate(() => {
        const els = [...document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, summary, [role=tab], [role=button]')]
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const size = (e) => { const r = e.getBoundingClientRect(); return Math.min(r.width, r.height); };
        return {
          horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
          targetsUnder24px: els.filter((e) => size(e) < 24).length,
          targetsUnder44px: els.filter((e) => size(e) < 44).length,
        };
      });
      console.log(file, JSON.stringify({ ...report, consoleErrors: errors.slice(0, 3) }));
    }
    await ctx.close();
  }
}
await browser.close();
