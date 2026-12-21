import { build as bundle } from 'esbuild';
import { build, preview } from 'vite';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { assertReaderActions, pageExecutor, pageShots } from './readerActions.js';

const fixture = await bundle({
  entryPoints: ['tests/e2e/desktopFixture.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  write: false,
  define: { 'import.meta.env': '{}' },
});
const outDir = process.env.MV_DESKTOP_DIST || (await mkdtemp(join(tmpdir(), 'mailvault-desktop-')));
let server, browser;
try {
  if (!process.env.MV_DESKTOP_DIST)
    await build({
      configFile: 'vite.config.js',
      logLevel: 'error',
      build: { outDir },
      plugins: [
        {
          name: 'desktop-e2e',
          transformIndexHtml: {
            order: 'pre',
            handler: (html) =>
              html.replace(
                '</body>',
                '<script type="module">window.loadSettingsStore = () => import("/src/stores/settingsStore.js");</script></body>',
              ),
          },
        },
      ],
    });
  server = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const url = new URL('app.html', server.resolvedUrls.local[0]);
  browser = await chromium.launch();
  const page = await browser.newPage({
    locale: 'en-US',
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(9500);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (process.env.MV_TRACE && ['error', 'warning'].includes(m.type())) console.log(m.text().slice(0, 170));
  });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  await page.addInitScript({ content: fixture.outputFiles[0].text });
  try {
    await page.goto(url.href);
    const rows = page.getByTestId('email-row');
    const list = page.locator('.mail-list');
    const button = (name) => list.getByRole('button', { name, exact: true });
    const artwork = rows.filter({ hasText: 'Rack & Rind — launch campaign, round three' });
    const booking = rows.filter({ hasText: 'Saturday, 20:00 — the usual table' });
    await booking.waitFor();
    await artwork.click();
    await page.locator('[data-mail-reader]').filter({ hasText: 'Ana Brandt' }).first().waitFor();
    // A selection across the message never paints the body's frame; text inside it still selects.
    await page.frameLocator('[data-mail-reader] iframe').first().locator('body :text("hero")').first().waitFor();
    assert.deepEqual(await page.evaluate(() => {
      const frame = document.querySelector('[data-mail-reader] iframe');
      const inner = frame.contentDocument;
      inner.getSelection().selectAllChildren(inner.body);
      const text = inner.getSelection().toString().trim();
      inner.getSelection().removeAllRanges();
      return { frame: getComputedStyle(frame).userSelect, text: text.length > 0 };
    }), { frame: 'none', text: true });
    // A prebuilt app (MV_DESKTOP_DIST) has no way in to its settings.
    if (!process.env.MV_DESKTOP_DIST) {
      await page.evaluate(async () => {
        window.__SETTINGS_STORE__ = (await window.loadSettingsStore()).useSettingsStore;
      });
      for (const width of [1440, 900]) {
        await page.setViewportSize({ width, height: 960 });
        console.log(
          'Reader actions',
          width,
          await assertReaderActions(pageExecutor(page), { ...pageShots(page, `desktop-${width}`), roomy: width > 1000 }),
        );
      }
      await page.setViewportSize({ width: 1440, height: 960 });
    }
    await page.getByTestId('mail-search-toggle').click();
    await page.getByTestId('search-tags-button').click();
    const sheet = page.locator('dialog.desk-sheet');
    await sheet.waitFor();
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    await page.getByTestId('mail-search-toggle').click();

    // The artwork has a PDF. The booking in a different inbox has no attachments.
    // Check actual row membership, then clear the filter to recover the booking.
    await button('Filters and view').click();
    const attachments = sheet.getByRole('switch', { name: 'With attachments' });
    await attachments.click();
    assert.equal(await attachments.getAttribute('aria-checked'), 'true');
    const show = sheet.getByRole('button', { name: /^Show \d+ emails$/ });
    const matches = Number((await show.innerText()).match(/\d+/)[0]);
    await show.click();
    await sheet.waitFor({ state: 'hidden' });
    await list.getByText(new RegExp(`^${matches} of \\d+ emails$`)).waitFor();
    await artwork.waitFor();
    await booking.waitFor({ state: 'hidden' });
    await button('Clear Attachments').click();
    await booking.waitFor();

    // Compare the date sheet's preview with the applied email count. Two
    // messages in the artwork conversation should be selected as one row.
    await button('Select messages').click();
    await button('By date').click();
    await sheet.getByRole('button', { name: 'Recent', exact: true }).click();
    const week = sheet.getByRole('button', { name: /^Last 7 days/ });
    const count = Number((await week.innerText()).match(/(\d+) emails/)[1]);
    assert.ok(count >= 2);
    await week.click();
    await sheet.getByRole('button', { name: `Select ${count} emails`, exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    const bar = page.getByTestId('selection-action-bar');
    await bar.filter({ hasText: new RegExp(`^${count} selected\\b`) }).waitFor();
    assert.equal(await artwork.getAttribute('aria-selected'), 'true');
    assert.match(await artwork.getAttribute('aria-label'), /2 of 2 selected/);
    await bar.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await bar.waitFor({ state: 'hidden' });
    assert.notEqual(await artwork.getAttribute('aria-selected'), 'true');
    assert.deepEqual(errors, []);
    console.log(
      `Passed desktop entry, reader, search sheet, attachment filter (${matches}), and date selection (${count}).`,
    );
  } catch (e) {
    console.error(errors, (await page.locator('body').innerText()).slice(0, 500));
    throw e;
  }
} finally {
  await browser?.close();
  await server?.close();
  if (!process.env.MV_DESKTOP_DIST) await rm(outDir, { recursive: true, force: true });
}
