/**
 * E2E: the daily tips.
 *
 * A new install gets one in-app tip a day, from the day after its first
 * account (src-core/src/lifecycle_mail.rs decides; the app draws the tip in
 * the inbox list among the mail at the time it came, components/LifecycleListRows.jsx).
 * A tip is delivered "now", so it is the list's newest row and drawn at the top. wdio.conf.js seeds this spec as a v21
 * install whose first account came a little over two days ago
 * (seedDailyTips), so tip 1 is due at launch. Tip 2 needs a day after tip 1:
 * the spec backdates tip 1 in the daemon's lifecycle.json, which the daemon
 * reads on every call, and asks again.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitForApp, waitForEmails } from './helpers.js';
import { appDataDir } from './mockImap.js';

const DAY = 86_400_000;
const lifecycleFile = () => join(appDataDir(browser.testDataDir), 'lifecycle.json');

// The tips drawn in the inbox list (never pinned above it while the list is in time order).
const tipRows = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid="lifecycle-list-row"]')].map((r) => r.innerText));

const openTip = async (title) => {
  await browser.execute((t) => {
    [...document.querySelectorAll('[data-testid="lifecycle-list-row"]')].find((r) => r.innerText.includes(t))?.click();
  }, title);
  await browser.waitUntil(async () => (await $('[data-testid="lifecycle-message"] h2').getText()) === title, {
    timeout: 10_000, timeoutMsg: `the tip "${title}" did not open in the reader`,
  });
};

/** A settings change the lifecycle hook listens to: the app asks the daemon again. */
const askAgain = () => browser.execute(() => {
  const s = window.__SETTINGS_STORE__;
  s.setState({ tipsStartedAt: s.getState().tipsStartedAt - 1 });
});

const setting = (key) => browser.execute((k) => window.__SETTINGS_STORE__.getState()[k], key);

describe('Daily tips', function () {
  this.timeout(240_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
  });

  it('draws tip 1 in the inbox list among the mail, the day after the first account, not pinned above it', async function () {
    expect(await setting('tipMessages')).toBe(true);
    await browser.waitUntil(async () => (await tipRows()).some((r) => r.includes('Your mail, in two places')), {
      timeout: 30_000, timeoutMsg: 'tip 1 never appeared in the inbox list',
    });
    const placed = await browser.execute(() => {
      const row = document.querySelector('[data-testid="lifecycle-list-row"]');
      return {
        inSlot: !!row?.closest('[data-index]'),
        unread: row?.dataset.unread,
        // Notes about Premium may be pinned; the tip never is.
        pinnedTip: [...document.querySelectorAll('[data-testid="lifecycle-pinned-row"]')].some((r) => r.innerText.includes('Your mail, in two places')),
      };
    });
    expect(placed).toEqual({ inSlot: true, unread: 'true', pinnedTip: false });
  });

  it('opens tip 1 with the three places mail lives, and Show me my vault switches to the vault', async function () {
    await openTip('Your mail, in two places');
    expect(await $('[data-testid="tip-counter"]').getText()).toBe('Tip 1 of 12');
    const states = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="tip-state"]')].map((s) => s.dataset.state));
    expect(states).toEqual(['server', 'local', 'only-copy']);
    // The seeded inbox has server mail: that block holds a real row of it.
    const serverRow = await browser.execute(() =>
      document.querySelector('[data-testid="tip-state"][data-state="server"] [data-testid="tip-state-row"]')?.dataset.example);
    expect(serverRow).toBe('false');
    expect(await $('[data-testid="tip-tomorrow"]').getText()).toMatch(/pick how your folders look/i);

    await $('[data-testid="tip-show-vault"]').click();
    await browser.waitUntil(async () => (await browser.execute(() => window.__MAIL_STORE__.getState().viewMode)) === 'local', {
      timeout: 10_000, timeoutMsg: 'Show me my vault did not switch the list to the vault',
    });
    expect(await $('[data-testid="lifecycle-message"]').isExisting()).toBe(false);
    await browser.execute(() => window.__MAIL_STORE__.getState().setViewMode('all'));
  });

  it('delivers tip 2 a day after tip 1', async function () {
    const store = JSON.parse(readFileSync(lifecycleFile(), 'utf8'));
    const tip1 = store.rows.find((r) => r.id === 'tip:1');
    expect(tip1).toBeTruthy();
    tip1.atMs -= DAY + 3_600_000;
    writeFileSync(lifecycleFile(), JSON.stringify(store));
    await askAgain();
    await browser.waitUntil(async () => (await tipRows()).some((r) => r.includes('How should your folders look?')), {
      timeout: 30_000, timeoutMsg: 'tip 2 never appeared in the inbox list',
    });
    // New and unread: bold, at the top (tip 1, backdated a day, may sit further down among the mail).
    const tip2Weight = await browser.execute(() => [...document.querySelectorAll('[data-testid="lifecycle-list-row"]')]
      .find((r) => r.innerText.includes('How should your folders look?'))?.dataset.unread);
    expect(tip2Weight).toBe('true');
  });

  it('tip 2 changes the folders at once, and Reset goes back to Tabs', async function () {
    await openTip('How should your folders look?');
    expect(await setting('sidebarFolders')).toBe('tabs');
    await $('[data-testid="tip-option"][data-value="shared"]').click();
    await browser.waitUntil(async () => (await setting('sidebarFolders')) === 'shared', { timeout: 5_000 });
    await browser.waitUntil(async () => (await browser.execute(() =>
      document.querySelector('[data-sidebar-folders]')?.dataset.sidebarFolders)) === 'shared', {
      timeout: 5_000, timeoutMsg: 'the sidebar did not switch to the list of folders',
    });
    expect(await $('[data-testid="tip-option"][data-value="shared"]').getAttribute('aria-pressed')).toBe('true');

    await $('[data-testid="tip-reset"]').click();
    await browser.waitUntil(async () => (await setting('sidebarFolders')) === 'tabs', {
      timeout: 5_000, timeoutMsg: 'Reset did not put Tabs back',
    });
  });

  it('the quiz opens as an email in the reader, applies every answer, shows the summary and ends the tips', async function () {
    await $('[data-testid="tip-quiz"]').click();
    await $('[data-testid="quiz-question"]').waitForExist({ timeout: 10_000 });
    // An email in the reader, in a note's frame: not a dialog.
    expect(await $('[data-testid="lifecycle-message"][data-kind="quiz"] [data-testid="tips-quiz"]').isExisting()).toBe(true);
    expect(await $('[role="dialog"]').isExisting()).toBe(false);
    for (const value of ['tree', 'gmail', 'two-column', 'light', 'manual', 'off']) {
      await $(`[data-testid="quiz-choice"][data-value="${value}"]`).click();
      await $('[data-testid="quiz-next"]').click();
    }
    await $('[data-testid="quiz-summary"]').waitForExist({ timeout: 10_000 });
    expect(await $('[data-testid="lifecycle-message"][data-kind="quiz"] [data-testid="quiz-done-art"]').isExisting()).toBe(true);
    expect((await $$('[data-testid="quiz-change"]')).length).toBeGreaterThan(0);
    expect(await setting('tipsDone')).toBe(true);
    expect(await setting('sidebarFolders')).toBe('tree');
    expect(await setting('markAsReadMode')).toBe('manual');

    await browser.waitUntil(async () => (await tipRows()).every((r) => !/Your mail, in two places|How should your folders look/.test(r)), {
      timeout: 15_000, timeoutMsg: 'the tips stayed in the list after the quiz',
    });

    await $('[data-testid="quiz-reset-all"]').click();
    await browser.waitUntil(async () => (await setting('sidebarFolders')) === 'tabs', {
      timeout: 5_000, timeoutMsg: 'Reset all did not put the folders back',
    });
    // The summary stays in the reader though Finish took the lessons out of the list.
    expect(await $('[data-testid="quiz-summary"]').isExisting()).toBe(true);
    await $('[data-testid="quiz-close"]').click();
    await browser.waitUntil(async () => !(await $('[data-testid="lifecycle-message"][data-kind="quiz"]').isExisting()), {
      timeout: 5_000, timeoutMsg: 'Done did not put the quiz away',
    });
    expect(await setting('tipsDone')).toBe(true);
  });
});
