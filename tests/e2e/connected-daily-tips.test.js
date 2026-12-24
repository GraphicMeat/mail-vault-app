/**
 * E2E: the daily lessons, delivered on their own.
 *
 * A new install gets one lesson a day, from the day after its first account
 * (src-core/src/lifecycle_mail.rs decides). The delivered lessons read as one thread, "MailVault
 * onboarding", drawn in the inbox list among the mail at the time the newest came
 * (components/LifecycleListRows.jsx), never pinned above it. wdio.conf.js seeds this spec as a v21
 * install whose first account came a little over two days ago (seedDailyTips), so lesson 1 is due
 * at launch. Lesson 2 needs a day after lesson 1: the spec backdates lesson 1 in the daemon's
 * lifecycle.json, which the daemon reads on every call, and asks again. The mock mailbox holds
 * mail dated years ahead, so the thread's row is looked for by scrolling the list (threadRow).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitForApp, waitForEmails } from './helpers.js';
import { appDataDir } from './mockImap.js';
import { wait, setting, click, realClick, reader, threadRow, threadRowNow, threadRows, openThread, exerciseCards } from './lessonHelpers.js';

const DAY = 86_400_000;
const lifecycleFile = () => join(appDataDir(browser.testDataDir), 'lifecycle.json');
const TIP1 = 'Your mail, in two places';
const TIP2 = 'How should your folders look?';

/** A settings change the lifecycle hook listens to: the app asks the daemon again. */
const askAgain = () => browser.execute(() => {
  const s = window.__SETTINGS_STORE__;
  s.setState({ tipsStartedAt: s.getState().tipsStartedAt - 1 });
});

const exists = (selector) => browser.execute((s) => !!document.querySelector(s), selector);

describe('Daily lessons', function () {
  this.timeout(300_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setLessonLeaveAsked(true));
  });

  it('delivers lesson 1 the day after the first account, as the onboarding thread in the inbox list, not pinned', async function () {
    expect(await setting('tipMessages')).toBe(true);
    await wait(async () => (await threadRows()).some((r) => r.id === 'tip:1'), 'the daemon did not deliver lesson 1', 30_000);
    // The row as it was found: a reload of the list can take it off screen before a second look.
    let row = null;
    await wait(async () => (row = await threadRow()) !== null, 'the onboarding thread never appeared in the inbox list', 30_000);
    expect(row).toEqual({ count: '1', unread: 'true', pinned: false, inSlot: true });
  });

  it('opens lesson 1 with the three places mail lives, and Show me my vault switches to the vault', async function () {
    await openThread();
    expect((await reader()).title).toBe(TIP1);
    expect((await reader()).live).toBe(true);
    expect(await browser.execute(() => document.querySelector('[data-testid="tip-counter"]')?.textContent)).toBe('Tip 1 of 25');
    const states = await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="tip-state"]')].map((s) => s.dataset.state));
    expect(states).toEqual(['server', 'local', 'only-copy']);
    // The seeded inbox has server mail: that block holds a real row of it.
    const serverRow = await browser.execute(() =>
      document.querySelector('[data-testid="tip-state"][data-state="server"] [data-testid="tip-state-row"]')?.dataset.example);
    expect(serverRow).toBe('false');
    expect(await browser.execute(() => document.querySelector('[data-testid="tip-tomorrow"]')?.textContent)).toMatch(/pick how your folders look/i);

    await realClick('[data-testid="tip-show-vault"]');
    await wait(async () => (await browser.execute(() => window.__MAIL_STORE__.getState().viewMode)) === 'local',
      'Show me my vault did not switch the list to the vault');
    expect(await reader()).toBeNull();
    await browser.execute(() => window.__MAIL_STORE__.getState().setViewMode('all'));
  });

  it('delivers lesson 2 a day after lesson 1, into the same thread, unread', async function () {
    const store = JSON.parse(readFileSync(lifecycleFile(), 'utf8'));
    const tip1 = store.rows.find((r) => r.id === 'tip:1');
    expect(tip1).toBeTruthy();
    tip1.atMs -= DAY + 3_600_000;
    writeFileSync(lifecycleFile(), JSON.stringify(store));
    await askAgain();
    await wait(async () => (await threadRows()).some((r) => r.id === 'tip:2'), 'the daemon did not deliver lesson 2', 30_000);
    let row = null;
    await wait(async () => (row = await threadRow())?.count === '2', 'the thread does not count two lessons', 30_000);
    expect(row.unread).toBe('true');
  });

  it('lesson 2, opened from the thread: Tabs, List and Tree each change the folders at once, and Reset goes back to Tabs', async function () {
    await openThread();
    expect((await reader()).title).toBe(TIP2);
    expect((await reader()).live).toBe(true);
    expect(await setting('sidebarFolders')).toBe('tabs');
    const option = (v) => `[data-testid="lifecycle-message"] [data-testid="tip-option"][data-setting="sidebarFolders"][data-value="${v}"]`;
    await realClick(option('shared'));
    await wait(async () => (await setting('sidebarFolders')) === 'shared', 'List did not take');
    await wait(async () => !(await exists('[data-testid="folder-tabs"]')), 'List left the folder tabs over the list');
    await realClick(option('tree'));
    await wait(async () => (await setting('sidebarFolders')) === 'tree', 'Tree did not take');
    await wait(() => exists('[data-testid="account-tree-folders"]'), 'Tree did not put the folders under the account');
    expect(await browser.execute((s) => document.querySelector(s)?.getAttribute('aria-pressed'), option('tree'))).toBe('true');
    // And with the mouse anywhere on each card: its name and all over its sample.
    await exerciseCards(2);

    await realClick('[data-testid="lifecycle-message"] [data-testid="tip-reset"]');
    await wait(async () => (await setting('sidebarFolders')) === 'tabs', 'Reset did not put Tabs back');
    await wait(() => exists('[data-testid="folder-tabs"]'), 'Reset did not bring the folder tabs back');
  });

  it('the quiz opens as an email in the reader, applies every answer, shows the summary and ends the lessons', async function () {
    await realClick('[data-testid="lifecycle-message"] [data-testid="tip-quiz"]');
    await wait(() => exists('[data-testid="quiz-question"]'), 'the quiz did not open');
    // An email in the reader, in a note's frame: not a dialog.
    expect(await exists('[data-testid="lifecycle-message"][data-kind="quiz"] [data-testid="tips-quiz"]')).toBe(true);
    expect(await exists('[role="dialog"]')).toBe(false);
    for (const value of ['tree', 'gmail', 'two-column', 'light', 'manual', 'off']) {
      await wait(() => exists(`[data-testid="quiz-choice"][data-value="${value}"]`), `the quiz did not offer ${value}`);
      await click(`[data-testid="quiz-choice"][data-value="${value}"]`);
      await click('[data-testid="quiz-next"]');
    }
    await wait(() => exists('[data-testid="quiz-summary"]'), 'the quiz did not end on its summary');
    expect(await exists('[data-testid="lifecycle-message"][data-kind="quiz"] [data-testid="quiz-done-art"]')).toBe(true);
    expect(await browser.execute(() => document.querySelectorAll('[data-testid="quiz-change"]').length)).toBeGreaterThan(0);
    expect(await setting('tipsDone')).toBe(true);
    expect(await setting('sidebarFolders')).toBe('tree');
    expect(await setting('markAsReadMode')).toBe('manual');

    await wait(async () => (await threadRows()).length === 0 && (await threadRowNow()) === null,
      'the lessons stayed in the list after the quiz', 15_000);

    await click('[data-testid="quiz-reset-all"]');
    await wait(async () => (await setting('sidebarFolders')) === 'tabs', 'Reset all did not put the folders back');
    // The summary stays in the reader though Finish took the lessons out of the list.
    expect(await exists('[data-testid="quiz-summary"]')).toBe(true);
    await click('[data-testid="quiz-close"]');
    await wait(async () => !(await exists('[data-testid="lifecycle-message"][data-kind="quiz"]')), 'Done did not put the quiz away');
    expect(await setting('tipsDone')).toBe(true);
  });
});
