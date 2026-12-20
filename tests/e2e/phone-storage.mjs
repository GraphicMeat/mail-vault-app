// node tests/e2e/phone-storage.mjs — real phone bundle, disposable browser and Tauri fixture.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { phoneConfig } from '../../vite.mobile.config.js';

async function exercise(browser, url, width, height) {
  const page = await browser.newPage({
    viewport: { width, height },
    isMobile: true,
    hasTouch: true,
    locale: 'en-US',
  });
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    // Keep Web Audio running as in production. Observe actual oscillator
    // starts and completion events, without changing audio or system volume.
    const start = OscillatorNode.prototype.start;
    window.chime = { started: 0, ended: 0 };
    OscillatorNode.prototype.start = function (...args) {
      window.chime.started++;
      this.addEventListener('ended', () => window.chime.ended++, { once: true });
      return start.apply(this, args);
    };
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const trace = () => page.evaluate(() => window.storageTrace);
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  try {
    await page.goto(url);
    await page.getByTestId('email-row').first().waitFor();
    const tip = page.getByTestId('mobile-daily-tip');
    await tip.getByRole('button', { name: 'Choose your inbox preview' }).click();
    await click('Two lines');
    await page.getByText('Can you check the colors?', { exact: true }).waitFor();
    await click('Save preview');
    await page.waitForFunction(
      () =>
        window.storageTrace.prefs.listPreviewLines === 2 &&
        JSON.parse(window.storageTrace.prefs.mobileLessonState).completed.includes('preview'),
    );
    await click('Next lesson');
    await click('Star or unstar');
    await click('Save swipe');
    await page.waitForFunction(() => window.storageTrace.prefs.swipeLeftAction === 'star');
    await click('Next lesson');
    await page.locator('.mobile-practice input').first().check();
    await page.locator('.mobile-practice input').nth(1).check();
    await click('Archive selected samples');
    assert.equal(await page.locator('.mobile-practice .desk-row').count(), 1);
    await click('Done');
    await page.waitForFunction(() => !JSON.parse(window.storageTrace.prefs.mobileLessonState).enabled);
    await tip.waitFor({ state: 'hidden' });
    const settings = page.getByTestId('settings-page');
    const open = async () => {
      const menu = page.locator('.compact-actions [aria-haspopup="dialog"]');
      if (await menu.isVisible()) {
        await menu.click();
        await page.getByTestId('open-settings').click();
      } else await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
    };
    const nav = async (group, item) => {
      const row = page.locator('.settings-nav-item:visible').filter({ hasText: group }).first();
      await open();
      await row.click();
      if (item) {
        if (await page.locator('.settings-window.settings-phone').isVisible())
          await page
            .locator('.settings-submenu .settings-nav-item')
            .filter({ hasText: item })
            .first()
            .click();
        else await settings.getByRole('tab', { name: item, exact: true }).click();
      }
    };
    const close = async () => {
      await settings.getByRole('button', { name: 'Close', exact: true }).first().click();
      await settings.waitFor({ state: 'hidden' });
    };
    await nav('Help & Support');
    await page.getByTestId('lessons-restart').click();
    await page.getByTestId('lessons-restart-yes').click();
    await page.getByTestId('lessons-restart-done').waitFor();
    await page.waitForFunction(
      () =>
        JSON.parse(window.storageTrace.prefs.mobileLessonState).enabled &&
        JSON.parse(window.storageTrace.prefs.mobileLessonState).completed.length === 0,
    );
    await close();
    await tip.waitFor();
    await nav('Mail preferences', 'Behavior');
    await click('Open Settings');
    const fallback = page.getByText('Open device settings to change your default email app.');
    await fallback.waitFor();
    await click('Open Settings');
    await fallback.waitFor({ state: 'hidden' });
    assert.equal((await trace()).settingsRequests, 2);
    await close();
    await nav('Mail preferences', 'Notifications');
    const preview = page.getByRole('switch', { name: 'Show email preview', exact: true });
    const previewSwitch = page.locator('label.toggle-switch').filter({ has: preview });
    await preview.waitFor();
    assert(await preview.isChecked(), 'Expected previews enabled on this profile');
    await previewSwitch.click();
    await page.waitForFunction(() => window.storageTrace.notificationPreview === false);
    await page.reload();
    await page.getByTestId('email-row').first().waitFor();
    await nav('Mail preferences', 'Notifications');
    await preview.waitFor();
    assert.equal(await preview.isChecked(), false, 'Lock screen preview must stay off after restart');
    await previewSwitch.click();
    await page.waitForFunction(() => window.storageTrace.notificationPreview === true);
    let tones = 0;
    for (const [name, notes] of [
      ['Ping', 3],
      ['Pop', 2],
      ['Tink', 3],
      ['Purr', 6],
      ['Glass', 4],
    ]) {
      await page.getByRole('button', { name: /New email sound/i }).click();
      await page.getByRole('option', { name, exact: true }).click();
      await page.waitForFunction((value) => window.storageTrace.prefs.mailChime === value, name);
      await click('Preview sound');
      tones += notes;
      await page.waitForFunction(
        (count) => window.chime.started === count && window.chime.ended === count,
        tones,
      );
    }
    await close();
    await nav('Storage', 'Storage');
    const card = page.locator('[data-mv-offline]');
    await card.waitFor();
    const clipped = await card.evaluate((el) =>
      [...el.querySelectorAll('button,label')].some(
        (item) => item.getBoundingClientRect().right > el.getBoundingClientRect().right + 1,
      ),
    );
    assert.equal(clipped, false, 'offline controls overflow');
    await card.locator('.toggle-switch').click();
    await page.waitForFunction(() => window.storageTrace.background === false);
    const options = card.locator('[data-mv-offline-account="a1"] .review-choice');
    assert.ok((await options.first().boundingBox()).height >= 44, 'Touch target height');
    for (const [option, duration] of [
      [2, '6m'],
      [3, '12m'],
      [4, 'all'],
      [1, '3m'],
      [0, '1m'],
    ]) {
      await options.nth(option).click();
      await page.waitForFunction((value) => window.storageTrace.windows.a1 === value, duration);
    }
    assert.deepEqual((await trace()).windows, { a1: '1m' });
    for (const [name, value] of [
      ['On Demand', 'onDemand'],
      ['Index Only', 'indexOnly'],
      ['Hoarder', 'hoarder'],
      ['Keep Recent', 'keepRecent'],
    ]) {
      await card.getByText(name, { exact: true }).click();
      await page.waitForFunction((mode) => window.storageTrace.prefs.fetchMode === mode, value);
      assert.equal(await page.getByTestId('download-mode').getAttribute('data-mode'), value);
    }
    assert.equal((await trace()).windows.a1, '1m');
    for (const [id, pref] of [
      ['bodies', 'searchIndexBodies'],
      ['image-text', 'searchIndexImageText'],
      ['attachments', 'searchIndexAttachments'],
    ]) {
      await page.getByTestId('search-index-' + id).click();
      await page.waitForFunction((key) => window.storageTrace.prefs[key] === false, pref);
    }
    assert.ok(
      await page
        .getByTestId('search-index-image-text')
        .evaluate((el) => el.matches(':disabled,[data-disabled]') || !!el.querySelector(':disabled')),
    );
    for (const n of [1, 2, 3, 4, 5]) {
      await page.getByTestId('search-mailbox-concurrency').click();
      await page.getByRole('option', { name: String(n), exact: true }).click();
      await page.waitForFunction((value) => window.storageTrace.prefs.searchMailboxConcurrency === value, n);
    }
    await page.getByTestId('search-index-rebuild').click();
    await page.waitForFunction(() => window.storageTrace.rebuilt === 1);
    const dialog = page.getByRole('alertdialog');
    for (const action of ['Clear offline mail', 'Remove all accounts']) {
      await click(action);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      assert.equal((await trace()).cleared, false);
      assert.deepEqual((await trace()).removed, []);
    }
    await click('Clear offline mail');
    await dialog.getByRole('button', { name: 'Clear offline mail' }).click();
    await page.locator('[data-mv-local-usage][data-count="0"]').waitFor();
    assert.equal((await trace()).cleared, true);
    await click('Download now');
    await page.locator('[data-mv-local-usage]:not([data-count="0"])').waitFor();
    await click('Remove all accounts');
    await dialog.getByRole('button', { name: 'Remove all accounts' }).click();
    await page.waitForFunction(() => window.storageTrace.removed.length === 3);
    assert.deepEqual((await trace()).removed.sort(), ['a1', 'a3', 'g1']);
    assert.deepEqual(errors, []);
    console.log('Passed mobile storage', width, height);
  } catch (error) {
    console.error(width, height, errors, await trace());
    throw error;
  } finally {
    await page.close();
  }
}
const outDir = await mkdtemp(join(tmpdir(), 'mailvault-storage-'));
let browser, server;
try {
  await build({
    ...phoneConfig,
    configFile: false,
    logLevel: 'error',
    build: { ...phoneConfig.build, outDir },
    plugins: [
      ...phoneConfig.plugins,
      {
        name: 'phone-storage-e2e',
        transformIndexHtml: {
          order: 'pre',
          handler: (html) => html.replace('/src/preview/phone.js', '/tests/e2e/phoneStorageFixture.js'),
        },
      },
    ],
  });
  server = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const url = new URL('mobile.html', server.resolvedUrls.local[0]).href;
  browser = await chromium.launch();
  for (const [width, height] of [
    [375, 667],
    [466, 678],
    [951, 669],
    [820, 1180],
  ])
    await exercise(browser, url, width, height);
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
