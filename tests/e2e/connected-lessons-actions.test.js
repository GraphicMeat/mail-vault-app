/**
 * E2E: every lesson picked in Settings > Help > Lessons arrives in the "MailVault onboarding"
 * thread and works there. For each of the 25 lessons the spec picks it from Settings (the lessons
 * are off in this seed: a picked one arrives all the same), checks it opened live in the reader
 * (no read-only preview, nothing inert), then works every action it has: each tab, an option in
 * each group (the setting changes), Reset, "More in Settings", an explainer's buttons and Got it.
 * Then the thread itself: one row in All inboxes and the top account's inbox only, every lesson
 * listed with when it came, Previous / Next, the footer's Tomorrow preview, the quiz, Stop, and
 * Delete. Last, a lesson picked in the Settings window opens in the main window's reader.
 */

import { waitForApp, waitForEmails, closeSettings } from './helpers.js';

const THREAD = 'MailVault onboarding';
const wait = (fn, timeoutMsg, timeout = 10_000) => browser.waitUntil(fn, { timeout, interval: 150, timeoutMsg });
const setting = (key) => browser.execute((k) => window.__SETTINGS_STORE__.getState()[k], key);
const click = (selector, index = 0) => browser.execute((s, i) => {
  const el = document.querySelectorAll(s)[i];
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  el.click();
  return true;
}, selector, index);

/** What the reader shows: its title, whether it is a live lesson (no preview, nothing inert). */
const reader = () => browser.execute(() => {
  const msg = document.querySelector('[data-testid="lifecycle-message"]');
  if (!msg) return null;
  return {
    title: msg.querySelector('h2')?.textContent || '',
    kind: msg.dataset.kind,
    live: !msg.closest('[inert]') && !msg.querySelector('[inert]:has([data-testid="tip-option"]), [data-testid="tip-peek"]'),
    date: msg.querySelector('[data-testid="lifecycle-message-date"]')?.textContent || '',
  };
});

/** What the app holds when a thread lookup fails: the lifecycle rows, the open one, the view. */
const why = () => browser.execute(() => {
  const l = window.__LIFECYCLE_STORE__?.getState();
  const m = window.__MAIL_STORE__.getState();
  return JSON.stringify({
    rows: l?.rows?.map((r) => `${r.id}${r.seen ? '' : '*'}${r.picked ? 'p' : ''}${r.dismissed ? 'x' : ''}`),
    openId: l?.openId, peek: l?.peek, quizOpen: l?.quizOpen,
    view: { mailbox: m.activeMailbox, folder: m.unifiedFolder, account: m.activeAccountId, scope: !!m.mailboxScope, viewMode: m.viewMode },
    dom: [...document.querySelectorAll('[data-testid="lifecycle-list-row"], [data-testid="lifecycle-pinned-row"]')].map((r) => r.innerText.slice(0, 60)),
    tipMessages: window.__SETTINGS_STORE__.getState().tipMessages,
    list: {
      emails: m.emails?.length, sorted: m.sortedEmails?.length, loading: m.loading, progress: !!m.loadingProgress,
      grouping: window.__SETTINGS_STORE__.getState().emailListGrouping,
      search: window.__SEARCH_STORE__?.getState().searchActive,
      rows: document.querySelectorAll('.virtual-row').length,
      scroll: document.querySelector('[data-testid="email-list"] [data-virtual-scroll], .email-list-scroll')?.scrollTop ?? null,
      explorer: !!document.querySelector('[data-testid="explorer"]'),
      pinnedBox: !!document.querySelector('[data-testid="lifecycle-pinned"]'),
      tail: !!document.querySelector('[data-testid="lifecycle-list-tail"]'),
      dataIndex0: document.querySelector('[data-index="0"]')?.innerText.slice(0, 80) ?? null,
    },
  });
});
const waitThread = async (fn, msg, timeout = 10_000) => {
  try { await wait(fn, msg, timeout); } catch (error) { throw new Error(`${msg}: ${await why()}`); }
};

const settingsOpen = () => browser.execute(() => !!document.querySelector('[data-testid="settings-content"]'));
const settingsPage = () => browser.execute(() => document.querySelector('[data-testid="settings-content"]')?.dataset.page || null);

/** Settings > Help, the Lessons card: each row's title, in order. */
async function openLessonsCard() {
  await browser.execute(() => window.__MAIL_STORE__.getState().requestSettingsTab('help', { section: 'lessons' }));
  await wait(async () => (await browser.execute(() => document.querySelectorAll('[data-testid="lesson-row"]').length)) === 25,
    'Settings > Help did not list the 25 lessons');
  return browser.execute(() => [...document.querySelectorAll('[data-testid="lesson-row"]')]
    .map((row) => row.querySelectorAll('span')[1]?.textContent || ''));
}

/** Pick lesson `n` in Settings: Settings closes and the lesson opens live in the reader. */
async function pick(n) {
  const titles = await openLessonsCard();
  const title = titles[n - 1];
  expect(title).toBeTruthy();
  await click('[data-testid="lesson-row"]', n - 1);
  await wait(async () => (await reader())?.title === title, `lesson ${n} ("${title}") did not open in the reader`);
  await wait(async () => !(await settingsOpen()), `Settings stayed open after picking lesson ${n}`);
  const shown = await reader();
  expect({ n, live: shown.live, dated: shown.date.length > 0 }).toEqual({ n, live: true, dated: true });
  return title;
}

/**
 * The thread's row in the list (or pinned above it), if this view shows it. It sits among the mail
 * at the time the newest lesson came, and the mock mailbox holds mail dated years ahead above it:
 * the list is scrolled through until the row is drawn (or its end is reached).
 */
async function threadRow() {
  await browser.execute(() => {
    const cell = document.querySelector('[data-index]');
    let box = cell?.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    if (box) box.scrollTop = 0;
  });
  for (let step = 0; step < 80; step += 1) {
    const found = await threadRowNow();
    if (found) return found;
    const moved = await browser.execute(() => {
      const cell = document.querySelector('[data-index]');
      let box = cell?.parentElement;
      while (box && !(box.scrollHeight > box.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      if (!box || box.scrollTop + box.clientHeight >= box.scrollHeight - 2) return false;
      box.scrollTop += box.clientHeight * 0.8;
      return true;
    });
    if (!moved) return threadRowNow();
    await browser.pause(60);
  }
  return threadRowNow();
}
const threadRowNow = () => browser.execute((subject) => {
  const row = [...document.querySelectorAll('[data-testid="lifecycle-list-row"], [data-testid="lifecycle-pinned-row"]')]
    .find((r) => r.innerText.includes(subject));
  return row ? { count: row.querySelector('[data-testid="lifecycle-thread-count"]')?.textContent || '1', unread: row.dataset.unread } : null;
}, THREAD);

/** Every option group in view: pick an option that is not on (and free), and see the setting take it. */
async function exerciseOptions(n) {
  const groups = await browser.execute(() => [...new Set([...document.querySelectorAll('[data-testid="lifecycle-message"] [data-testid="tip-option"]')]
    .map((b) => b.dataset.setting))]);
  for (const key of groups) {
    const target = await browser.execute((k) => {
      const all = [...document.querySelectorAll(`[data-testid="lifecycle-message"] [data-testid="tip-option"][data-setting="${k}"]`)];
      const free = all.findIndex((b) => b.getAttribute('aria-pressed') !== 'true' && !b.disabled && !b.querySelector('[data-testid="tip-option-premium"]'));
      return free < 0 ? null : { index: free, value: all[free].dataset.value };
    }, key);
    if (!target) continue;
    await click(`[data-testid="lifecycle-message"] [data-testid="tip-option"][data-setting="${key}"]`, target.index);
    await wait(() => browser.execute((k, v) => document.querySelector(
      `[data-testid="lifecycle-message"] [data-testid="tip-option"][data-setting="${k}"][data-value="${CSS.escape(v)}"]`)
      ?.getAttribute('aria-pressed') === 'true', key, target.value),
    `lesson ${n}: picking ${key} = ${target.value} did not take`);
  }
  return groups.length;
}

describe('Lessons picked in Settings, and every action in them', function () {
  this.timeout(900_000);
  let titles;

  before(async function () {
    await waitForApp();
    await waitForEmails();
    // The one-time "Leave this lesson?" question is its own spec's business.
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setLessonLeaveAsked(true));
    titles = await openLessonsCard();
    await closeSettings();
  });

  for (let n = 1; n <= 25; n += 1) {
    it(`lesson ${n}: arrives from Settings and every action in it works`, async function () {
      const title = await pick(n);

      // Each tab switches, and each tab's options apply.
      const tabs = await browser.execute(() => document.querySelectorAll('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]').length);
      let groups = 0;
      if (tabs) {
        for (let i = 0; i < tabs; i += 1) {
          await click('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]', i);
          await wait(() => browser.execute((j) => document.querySelectorAll('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]')[j]
            ?.getAttribute('aria-selected') === 'true', i), `lesson ${n}: tab ${i + 1} did not switch`);
          groups += await exerciseOptions(n);
        }
      } else {
        groups = await exerciseOptions(n);
      }

      // Reset puts the lesson's settings back: the "is on" line goes.
      if (groups && await browser.execute(() => !!document.querySelector('[data-testid="lifecycle-message"] [data-testid="tip-reset"]'))) {
        await click('[data-testid="lifecycle-message"] [data-testid="tip-reset"]');
        await wait(() => browser.execute(() => !document.querySelector('[data-testid="lifecycle-message"] [data-testid="tip-applied"]')
          || document.querySelectorAll('[data-testid="lifecycle-message"] [data-testid="tip-group"]').length === 1),
        `lesson ${n}: Reset left the applied line`);
      }

      // Every way into Settings opens Settings; the lesson is still there after.
      let links = 0;
      for (const selector of ['[data-testid="tip-more-settings"]', '[data-testid="tip-action"][data-kind="settings"]', '[data-testid="tip-see-premium"]']) {
        const count = await browser.execute((s) => document.querySelectorAll(`[data-testid="lifecycle-message"] ${s}`).length, selector);
        for (let i = 0; i < count; i += 1) {
          await click(`[data-testid="lifecycle-message"] ${selector}`, i);
          links += 1;
          await wait(settingsOpen, `lesson ${n}: ${selector} did not open Settings`);
          expect(await settingsPage()).toBeTruthy();
          await closeSettings();
          await wait(async () => !(await settingsOpen()), `lesson ${n}: Settings did not close`);
          await wait(async () => (await reader())?.title === title, `lesson ${n}: the lesson left the reader after Settings`);
        }
      }

      // Got it (lesson 1's own, or an explainer's `done`) closes the lesson.
      const done = await browser.execute(() => !!document.querySelector(
        '[data-testid="lifecycle-message"] [data-testid="tip-got-it"], [data-testid="lifecycle-message"] [data-testid="tip-action"][data-kind="done"]'));
      console.log(`LESSON ${n} "${title}": tabs=${tabs} option-groups=${groups} settings-links=${links} got-it=${done}`);
      if (done) {
        await click('[data-testid="lifecycle-message"] [data-testid="tip-got-it"], [data-testid="lifecycle-message"] [data-testid="tip-action"][data-kind="done"]');
        await wait(async () => (await reader()) === null, `lesson ${n}: Got it did not close the lesson`);
      }
      // Lesson 1's Show me my vault switches the list to the vault.
      if (n === 1) {
        await pick(1);
        await click('[data-testid="tip-show-vault"]');
        await wait(async () => (await browser.execute(() => window.__MAIL_STORE__.getState().viewMode)) === 'local',
          'Show me my vault did not switch the list to the vault');
        await browser.execute(() => window.__MAIL_STORE__.getState().setViewMode('all'));
      }
    });
  }

  it('the lessons are one thread, "MailVault onboarding", in All inboxes and the top account\'s inbox only', async function () {
    const accounts = await browser.execute(() => {
      const accts = window.__MAIL_STORE__.getState().accounts;
      const s = window.__SETTINGS_STORE__.getState();
      return s.getOrderedAccounts(accts).filter((a) => !s.hiddenAccounts?.[a.id]).map((a) => a.id);
    });
    expect(accounts.length).toBeGreaterThan(1);
    await browser.execute((id) => window.__MAIL_STORE__.getState().setActiveAccount(id), accounts[0]);
    await wait(async () => (await threadRow())?.count === '25', 'the top account\'s inbox does not show the 25-lesson thread', 60_000);
    await browser.execute((id) => window.__MAIL_STORE__.getState().setActiveAccount(id), accounts[1]);
    await wait(async () => (await browser.execute(() => window.__MAIL_STORE__.getState().activeAccountId)) === accounts[1], 'account switch');
    await wait(async () => (await threadRow()) === null, 'the second account\'s inbox shows the lessons too', 60_000);
    await click('[data-testid="all-inboxes-btn"]');
    await wait(async () => (await browser.execute(() => window.__MAIL_STORE__.getState().activeMailbox)) === 'UNIFIED', 'All inboxes did not open');
    await wait(async () => (await threadRow())?.count === '25', 'All inboxes does not show the lessons\' thread', 60_000);
  });

  it('the reader lists every lesson with when it came; a click, Previous and Next move through them', async function () {
    expect(await threadRow()).toBeTruthy();
    await browser.execute((subject) => [...document.querySelectorAll('[data-testid="lifecycle-list-row"], [data-testid="lifecycle-pinned-row"]')]
      .find((r) => r.innerText.includes(subject))?.click(), THREAD);
    await wait(async () => !!(await reader()), 'the thread did not open');
    const items = await browser.execute(() => [...document.querySelectorAll('[data-testid="lesson-thread-item"]')].map((i) => i.innerText));
    expect(items).toHaveLength(25);
    items.forEach((text) => expect(text).toMatch(/\d{1,2}:\d{2}/));
    await click('[data-testid="lesson-thread-item"]', 4);
    await wait(async () => (await reader())?.title === titles[4], 'a click on lesson 5 in the thread did not open it');
    await click('[data-testid="lesson-thread-next"]');
    await wait(async () => (await reader())?.title === titles[5], 'Next did not open lesson 6');
    await click('[data-testid="lesson-thread-previous"]');
    await wait(async () => (await reader())?.title === titles[4], 'Previous did not go back to lesson 5');
  });

  it('the footer: Tomorrow previews the next lesson and Back returns; the quiz opens; Stop stops the daily lessons', async function () {
    await click('[data-testid="tip-tomorrow-link"]');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="tip-peek"]')), 'Tomorrow did not open the preview');
    await click('[data-testid="tip-peek-back"]');
    await wait(async () => (await reader())?.title === titles[4] && (await reader()).live, 'Back did not return to the lesson');

    await click('[data-testid="tip-quiz"]');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="lifecycle-message"][data-kind="quiz"] [data-testid="quiz-question"]')),
      'the quiz did not open');
    await click('[data-testid="lifecycle-message-close"]');
    await wait(async () => (await reader()) === null, 'the quiz did not close');

    await browser.execute(() => window.__SETTINGS_STORE__.setState({ tipMessages: true }));
    await waitThread(async () => (await threadRow()) !== null, 'the thread is not in All inboxes', 60_000);
    await browser.execute((subject) => [...document.querySelectorAll('[data-testid="lifecycle-list-row"], [data-testid="lifecycle-pinned-row"]')]
      .find((r) => r.innerText.includes(subject))?.click(), THREAD);
    await waitThread(async () => !!(await reader()), 'the thread did not open again');
    // Stop asks first: Keep one a day changes nothing, Stop the lessons turns them off.
    await click('[data-testid="tip-stop"]');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="lessons-stop"]')), 'Stop these tips did not ask');
    await click('[data-testid="lessons-stop-keep"]');
    await wait(() => browser.execute(() => !document.querySelector('[data-testid="lessons-stop"]')), 'Keep one a day did not close the question');
    expect(await setting('tipMessages')).toBe(true);
    await click('[data-testid="tip-stop"]');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="lessons-stop"]')), 'Stop these tips did not ask again');
    await click('[data-testid="lessons-stop-confirm"]');
    await wait(async () => (await setting('tipMessages')) === false, 'Stop the lessons did not turn the daily lessons off');
  });

  it('Delete on the thread removes every lesson', async function () {
    await waitThread(async () => (await threadRow()) !== null, 'the thread is not in All inboxes to delete', 60_000);
    // No Delete button of its own: the row's actions are the user's row actions for mail (this
    // harness: a favourite and a menu), offering only Mark as read and Delete.
    const offered = await browser.execute((subject) => {
      const row = [...document.querySelectorAll('[data-testid="lifecycle-list-row"]')].find((r) => r.innerText.includes(subject));
      const box = row?.querySelector('[data-testid="lifecycle-row-actions"]');
      if (!box) return null;
      const trigger = [...box.querySelectorAll('button[aria-haspopup]')][0];
      trigger?.click();
      return {
        own: !!row.querySelector('[data-testid="lifecycle-list-delete"]'),
        buttons: [...box.querySelectorAll('button')].map((b) => b.getAttribute('aria-label')).filter(Boolean),
      };
    }, THREAD);
    expect(offered).toBeTruthy();
    expect(offered.own).toBe(false);
    await browser.pause(300);
    // A wheel's wedges are icon-only: their name is the aria-label.
    const items = await browser.execute(() => [...document.querySelectorAll('[role="menuitem"]')]
      .map((i) => i.textContent.trim() || i.getAttribute('aria-label') || '').filter(Boolean));
    const all = [...new Set([...offered.buttons, ...items])].filter((l) => !/quick actions/i.test(l));
    expect(all.length).toBeGreaterThan(0);
    all.forEach((label) => expect(['Mark as read', 'Delete']).toContain(label));
    expect(all).toContain('Delete');
    await browser.execute(() => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find((i) => (i.textContent.trim() || i.getAttribute('aria-label')) === 'Delete');
      if (item) { item.click(); return; }
      [...document.querySelectorAll('[data-testid="lifecycle-row-actions"] button')].find((b) => b.getAttribute('aria-label') === 'Delete')?.click();
    });
    await waitThread(async () => (await threadRow()) === null, 'Delete left the lessons\' thread in All inboxes', 60_000);
  });

  it('a lesson picked in the Settings window opens in the main window\'s reader', async function () {
    const main = await browser.getWindowHandle();
    await browser.execute(() => { window.__SETTINGS_IN_WINDOW__ = true; });
    try {
      await browser.execute(() => window.__MAIL_STORE__.getState().requestSettingsTab('help', { section: 'lessons' }));
      await wait(async () => (await browser.getWindowHandles()).length === 2, 'Settings did not open its window', 15_000);
      const other = (await browser.getWindowHandles()).find((h) => h !== main);
      await browser.switchToWindow(other);
      await wait(async () => (await browser.execute(() => document.querySelectorAll('[data-testid="lesson-row"]').length)) === 25,
        'the Settings window did not list the lessons', 15_000);
      await click('[data-testid="lesson-row"]', 12);
      await browser.switchToWindow(main);
      await wait(async () => (await reader())?.title === titles[12], 'lesson 13 picked in the Settings window did not open in the main window');
      expect((await reader()).live).toBe(true);
      await click('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]', 1);
      await wait(() => browser.execute(() => document.querySelectorAll('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]')[1]
        ?.getAttribute('aria-selected') === 'true'), 'lesson 13\'s second tab did not switch');
      await waitThread(async () => (await threadRow())?.count === '1', 'the picked lesson is not back in the thread', 60_000);
    } finally {
      await browser.execute(() => { window.__SETTINGS_IN_WINDOW__ = false; });
      for (const handle of await browser.getWindowHandles()) {
        if (handle === main) continue;
        await browser.switchToWindow(handle);
        await browser.closeWindow();
      }
      await browser.switchToWindow(main);
    }
  });
});
