/**
 * E2E: the lessons walked through by "Tomorrow". Lesson 1 is picked in Settings (the lessons are
 * off in this seed, so nothing arrives on its own); then each lesson's footer link "Tomorrow: ..."
 * delivers the next lesson now into the "MailVault onboarding" thread, dated at the click, and
 * opens it live: every option in it changes the app's setting (real clicks). Lesson 2's folder
 * layout is checked in the sidebar itself: Tabs, List and Tree each take. At the end the thread
 * holds all 25 lessons, in order, each with when it came, and lesson 25 says it is the last.
 */

import { waitForApp, waitForEmails, switchToFolder } from './helpers.js';
import { wait, reader, pick, realClick, exerciseLesson, threadRows, openLessonsCard } from './lessonHelpers.js';
import { closeSettings } from './helpers.js';

const sidebarFolders = () => browser.execute(() => ({
  store: window.__SETTINGS_STORE__.getState().sidebarFolders,
  tabs: !!document.querySelector('[data-testid="folder-tabs"]'),
  tree: !!document.querySelector('[data-testid="account-tree-folders"]'),
}));
const LESSON2 = (value) => `[data-testid="lifecycle-message"] [data-testid="tip-option"][data-setting="sidebarFolders"][data-value="${value}"]`;

describe('Lessons through Tomorrow: one thread of all 25, each live', function () {
  this.timeout(900_000);
  let titles;

  before(async function () {
    await waitForApp();
    await waitForEmails();
    // The top account's inbox: the lessons' thread is drawn among the mail at the time it came, and
    // All Inboxes holds a screenful of fixtures dated 2028 above it.
    await switchToFolder('luke@mock.test', 'INBOX');
    // The seed groups threads, where a row has no chevron: lessons unfold in the list in the app's
    // own default.
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setThreadMode('expandable'));
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setLessonLeaveAsked(true));
    titles = await openLessonsCard();
    await closeSettings();
    expect(titles).toHaveLength(25);
  });

  it('lesson 1, picked in Settings, starts the thread', async function () {
    await pick(1);
    expect((await threadRows()).map((r) => r.id)).toEqual(['tip:1']);
  });

  for (let n = 2; n <= 25; n += 1) {
    it(`Tomorrow on lesson ${n - 1} delivers lesson ${n} now, live, and its options change the settings`, async function () {
      const before = await threadRows();
      expect(before).toHaveLength(n - 1);
      const t0 = await browser.execute(() => Date.now());
      await realClick('[data-testid="lifecycle-message"] [data-testid="tip-tomorrow-link"]');
      await wait(async () => (await reader())?.title === titles[n - 1], `Tomorrow on lesson ${n - 1} did not open lesson ${n} ("${titles[n - 1]}")`);
      await wait(async () => (await threadRows()).length === n, `lesson ${n} did not arrive in the thread`);
      const t1 = await browser.execute(() => Date.now());

      const shown = await reader();
      expect({ n, live: shown.live }).toEqual({ n, live: true });
      const rows = await threadRows();
      const row = rows[rows.length - 1];
      expect(row.id).toBe(`tip:${n}`);
      // Dated at the click (the daemon's clock; a second either side for the two clocks).
      expect(row.atMs).toBeGreaterThanOrEqual(t0 - 1000);
      expect(row.atMs).toBeLessThanOrEqual(t1 + 1000);
      // The unfolded thread lists it, last, with the time it came.
      const items = await browser.execute(() => [...document.querySelectorAll('[data-testid="lesson-thread-item"]')].map((i) => i.innerText));
      expect(items).toHaveLength(n);
      expect(items[n - 1]).toContain(titles[n - 1]);
      expect(items[n - 1]).toMatch(/\d{1,2}:\d{2}/);

      if (n === 2) {
        // The reported case: Tabs to List and Tree, each by a real click, each seen in the sidebar.
        await realClick(LESSON2('shared'));
        await wait(async () => (await sidebarFolders()).store === 'shared', 'lesson 2: List did not take');
        await wait(async () => !(await sidebarFolders()).tabs, 'lesson 2: List left the folder tabs over the list');
        await realClick(LESSON2('tree'));
        await wait(async () => (await sidebarFolders()).store === 'tree', 'lesson 2: Tree did not take');
        await wait(async () => (await sidebarFolders()).tree, 'lesson 2: Tree did not put the folders under the account');
        await realClick(LESSON2('tabs'));
        await wait(async () => (await sidebarFolders()).store === 'tabs', 'lesson 2: Tabs did not take back');
      }

      const worked = await exerciseLesson(n, { cards: n === 2 });
      console.log(`LESSON ${n} "${titles[n - 1]}" via Tomorrow: tabs=${worked.tabs} groups=${worked.groups} options-taken=${worked.taken} card-clicks=${worked.clicks}`);
    });
  }

  it('the thread ends with all 25 lessons in order, and lesson 25 says it is the last', async function () {
    const rows = await threadRows();
    expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 25 }, (_, i) => `tip:${i + 1}`));
    const items = await browser.execute(() => [...document.querySelectorAll('[data-testid="lesson-thread-item"]')].map((i) => i.innerText));
    expect(items).toHaveLength(25);
    items.forEach((text, i) => expect(text).toContain(titles[i]));
    expect(await browser.execute(() => !!document.querySelector('[data-testid="lifecycle-message"] [data-testid="tip-last"]'))).toBe(true);
    expect(await browser.execute(() => !!document.querySelector('[data-testid="lifecycle-message"] [data-testid="tip-tomorrow-link"]'))).toBe(false);
  });
});
