// npm run test:e2e:phone — production phone entry, isolated fixture data and browser profile.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, preview } from 'vite';
import { remote } from 'webdriverio';
import { phoneConfig } from '../../vite.mobile.config.js';
import { assertSidebarFooter } from './sidebarFooter.js';

async function checkPhone(url, width, height, layout) {
  const browser = await remote({ logLevel: 'error', capabilities: {
    browserName: 'chrome', 'wdio:enforceWebDriverClassic': true,
    'goog:chromeOptions': { args: ['--headless=new', '--lang=en-US'],
      mobileEmulation: { deviceMetrics: { width, height, pixelRatio: 2, mobile: true, touch: true } } },
  } });
  const wait = (fn, timeoutMsg) => browser.waitUntil(() => browser.execute(fn), { timeout: 15000, interval: 100, timeoutMsg });
  const click = async selector => {
    const element = browser.$(selector);
    await element.waitForDisplayed({ timeout: 10000 });
    await element.click();
  };
  const menu = '.compact-actions [aria-haspopup="dialog"]';
  try {
    await browser.url(url);
    await wait(() => !!document.querySelector('[data-testid="email-row"]'), 'Inbox did not load');
    const metrics = await browser.execute(() => {
      const rect = sel => document.querySelector(sel)?.getBoundingClientRect();
      return {
        menu: rect('.compact-actions [aria-haspopup="dialog"]').left,
        top: rect('.compact-brand').top,
        compose: rect('.compact-compose').left,
        split: !!document.querySelector('[data-split-mail]'),
        listRight: rect('[data-mail-list]').right,
        readerLeft: rect('[data-mail-reader]')?.left,
        readerRight: rect('[data-mail-reader]')?.right,
        extraBars: [...document.querySelectorAll('.mail-list-custody-status, .mail-state-legend')].some(el => el.offsetHeight > 0),
        sender: parseFloat(getComputedStyle(document.querySelector('.ios-sender')).fontSize),
      };
    });
    assert.equal(metrics.split, layout === 'open');
    assert.ok(metrics.sender >= 18);
    assert.equal(metrics.extraBars, false);
    if (layout === 'open') {
      assert.ok(metrics.listRight > 350 && metrics.listRight <= metrics.readerLeft, JSON.stringify(metrics));
      assert.ok(metrics.readerRight <= width - 84 && metrics.readerRight - metrics.readerLeft > 400, JSON.stringify(metrics));
    }
    if (layout !== 'regular') {
      assert.ok(metrics.menu >= 20 && metrics.top >= 16, JSON.stringify(metrics));
      assert.ok(metrics.compose >= width - 84);
    } else assert.ok(metrics.menu < 20 && metrics.compose < width - 42);
    await click(menu);
    await wait(() => !!document.querySelector('[data-testid="view-count-v1"]'), 'Missing saved view badge');
    await assertSidebarFooter(browser, 44);
    assert.equal(await browser.$('.sidebar-version').isExisting(), false);
    const badge = browser.$('.compact-drawer [data-testid="view-count-v1"]');
    await badge.waitForDisplayed({ timeout: 5000 });
    assert.equal(await badge.getText(), '1');
    assert.equal(await browser.$('[aria-label="Personal"] .sidebar-group-open').isExisting(), true);
    assert.equal(await browser.$('[aria-label="Personal"] .sidebar-account-open').isExisting(), false);
    await click('[data-testid="view-row-v1"]');
    await wait(() => document.querySelector('[data-testid="row-subject"]')?.textContent === 'Archived invoice', 'Wrong saved view results');
    await click('[data-testid="row-subject"]');
    await wait(() => !!window.lastBodyRequest, 'No message requested');
    const request = await browser.execute(() => window.lastBodyRequest);
    assert.equal(request.accountId, 'a3');
    assert.equal(request.folder, 'Archive');
    await click(menu);
    await click('[aria-label="Work"] .sidebar-group-open');
    await wait(() => {
      const subjects = [...document.querySelectorAll('[data-testid="row-subject"]')];
      return subjects.length > 0 && subjects.every(s => s.textContent.startsWith('a1 '));
    }, 'Group did not scope the inbox to Work');
    console.log('Passed:', layout, width, height);
  } finally {
    await browser.deleteSession();
  }
}

const outDir = await mkdtemp(join(tmpdir(), 'mailvault-phone-'));
let server;
try {
  await build({ ...phoneConfig, configFile: false, logLevel: 'error', build: { ...phoneConfig.build, outDir },
    plugins: [...phoneConfig.plugins, { name: 'phone-e2e', transformIndexHtml: {
      order: 'pre', handler: html => html.replace('/src/preview/phone.js', '/tests/e2e/phoneFixture.js'),
    } }] });
  server = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const url = new URL('mobile.html', server.resolvedUrls.local[0]).href;
  await checkPhone(url, 466, 678, 'folded');
  await checkPhone(url, 951, 669, 'open');
  await checkPhone(url, 375, 667, 'regular');
} finally {
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
