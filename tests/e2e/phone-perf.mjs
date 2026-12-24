// The perf-gate build's page hooks (src/preview/deviceHooks.js) on the real phone app: the probe
// scrolls and taps the shipped list, and each store screenshot screen opens. Chromium's numbers are
// not a verdict on a phone; scripts/mobile-perf-gate.sh measures those.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { build, preview } from 'vite';

process.env.MV_PERF_GATE = '1';
const { default: phone } = await import('../../vite.mobile.config.js');

const outDir = await mkdtemp(join(tmpdir(), 'mv-phone-perf-'));
let server;
let browser;
try {
  await build({
    ...phone, configFile: false, logLevel: 'error', build: { ...phone.build, outDir },
    plugins: [...phone.plugins, {
      name: 'phone-perf',
      transformIndexHtml: { order: 'pre', handler: (html) => html.replace('/src/preview/phone.js', '/tests/e2e/phonePerfFixture.js') },
    }],
  });
  server = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  browser = await chromium.launch();
  const open = async (query) => {
    const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, locale: 'en-US' });
    page.setDefaultTimeout(20_000);
    await page.addInitScript(() => { window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }; });
    await page.goto(new URL('mobile.html' + query, server.resolvedUrls.local[0]).href);
    return page;
  };
  const screens = {
    'ui=list': (page) => page.getByTestId('email-row').first().waitFor(),
    'ui=viewer': (page) => page.locator('[data-mail-reader] iframe').waitFor(),
    'ui=compose': (page) => page.getByTestId('compose-subject').waitFor(),
    // A finished word is a chip in the box, not its text.
    'ui=search&q=report': (page) => page.locator('#mail-search-panel').getByText('report').first().waitFor(),
    'ui=settings': (page) => page.locator('[data-testid=settings-page] [data-home]').waitFor(),
    'ui=premium': (page) => page.locator('[data-testid=settings-page]').getByText('Premium').first().waitFor(),
  };
  await Promise.all(Object.entries(screens).map(async ([query, check]) => {
    const page = await open('?' + query);
    await check(page).catch((error) => { throw new Error(`${query}: ${error.message}`); });
    // The line mobile-run.sh waits for before its screenshot.
    await page.waitForFunction(() => window.logged.some((line) => line.includes('"screen"')));
    if (process.env.MV_SHOTS) await page.screenshot({ path: join(process.env.MV_SHOTS, query.replace(/\W/g, '-') + '.png') });
    await page.close();
  }));
  const page = await open('?perf=1');
  await page.waitForFunction(() => window.perfReport, null, { timeout: 60_000 });
  const report = await page.evaluate(() => window.perfReport);
  console.log('Phone perf probe', JSON.stringify(report));
  assert.equal(report.rows, 500);
  assert.ok(report.frames >= 200, 'the scroll skipped rows');
  assert.equal(report.reachedEnd, true);
  assert.equal(report.taps, 20);
  assert.ok(report.tapToPaint > 0);
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
