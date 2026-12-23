/** Reader layouts against the real WebKit view and mock IMAP bodies. */
import { waitForApp, waitForEmails, switchToFolder } from './helpers.js';
import { openThreadOptions, threadCount } from './threadView.js';
import { clickInSheet, openSheet } from './listTools.js';
import { CROSS_FOLDER_SUBJECT, CROSS_FOLDER_INBOX_BODY, CROSS_FOLDER_SENT_BODY } from './mockImap.js';

const LAYOUTS = { timeline: 'Timeline', compact: 'Compact', split: 'Split view' };

/** Thread options, then the layout, as a user picks it; the sheet closes and marks the choice. */
async function chooseLayout(layout) {
  expect(await openThreadOptions()).toBe(true);
  await clickInSheet(LAYOUTS[layout]);
  await browser.waitUntil(async () => (await openSheet()) === null, { timeoutMsg: 'the layout did not close Thread options' });
  await browser.waitUntil(async () => browser.execute(value => window.__SETTINGS_STORE__.getState().threadReaderLayout === value, layout));
  // The control shows the choice, and no other.
  expect(await openThreadOptions()).toBe(true);
  expect(await browser.execute(names => [...[...document.querySelectorAll('dialog.desk-sheet[open]')].at(-1)
    .querySelectorAll('button[aria-pressed="true"]')].map(button => button.textContent.trim()).filter(text => names.includes(text)),
  Object.values(LAYOUTS))).toEqual([LAYOUTS[layout]]);
  await browser.execute(() => [...document.querySelectorAll('dialog.desk-sheet[open]')].at(-1)
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  await browser.waitUntil(async () => (await openSheet()) === null, { timeoutMsg: 'Thread options did not close' });
  await expectSeparatedRows();
}
const bodies = () => browser.execute(() => [...document.querySelectorAll('.thread-reader .email-content')].map(node => node.textContent).join('\n'));

async function expectSeparatedRows() {
  await browser.waitUntil(async () => browser.execute(() => {
    const rows = [...document.querySelectorAll('.thread-reader-content [data-index]')];
    return rows.length > 0 && rows.slice(1).every((row, index) =>
      row.getBoundingClientRect().top >= rows[index].getBoundingClientRect().bottom - 1);
  }), { timeout: 5000, timeoutMsg: 'Conversation messages must not overlap after a layout or body size change' });
}

/** The fold of each message: its compact line, or the header's chevron. The
 * reader's menus and panels state aria-expanded too, and are not messages. */
const FOLDED = '.thread-reader [data-testid="thread-email-header"] > button[aria-expanded="false"], .thread-reader [data-testid="header-toggle"][aria-expanded="false"]';

async function expandAll() {
  await browser.execute((folded) => {
    for (const button of document.querySelectorAll(folded)) button.click();
  }, FOLDED);
  await browser.waitUntil(async () => {
    const text = await bodies();
    return text.includes(CROSS_FOLDER_INBOX_BODY) && text.includes(CROSS_FOLDER_SENT_BODY);
  }, { timeout: 30000, timeoutMsg: 'Both mailbox-specific bodies should be readable' });
  await expectSeparatedRows();
}

describe('Thread reader layouts', function () {
  this.timeout(180000);
  before(async () => {
    await waitForApp();
    await waitForEmails();
    // A launch opens All Inboxes; the fixtures are in luke's INBOX.
    await switchToFolder('luke@mock.test', 'INBOX');
    await browser.execute(() => window.__SETTINGS_STORE__.setState({ threadMode: 'grouped', threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' }));
    await browser.waitUntil(async () => browser.execute(subject => {
      const row = [...document.querySelectorAll('[data-testid="email-row"]')].find(node => node.offsetHeight && Number(node.dataset.threadCount) > 1 && node.textContent.includes(subject));
      if (!row) return false;
      row.click();
      return true;
    }, CROSS_FOLDER_SUBJECT), { timeout: 45000 });
    await browser.waitUntil(async () => (await threadCount()) > 1, { timeout: 15000, timeoutMsg: 'the conversation never opened' });
  });

  it('timeline reads the correct bodies from INBOX and Sent', async () => {
    await expandAll();
    expect(await bodies()).not.toContain('Body of mock message');
  });

  it('remeasures already-expanded messages across repeated layout changes', async () => {
    // Both bodies are open: their heights stay unchanged when Timeline becomes
    // Compact, so ResizeObserver alone cannot restore a cleared height cache.
    for (const layout of ['compact', 'timeline', 'split', 'compact', 'timeline']) {
      await chooseLayout(layout);
    }
    await expandAll();
  });

  it('compact summaries open messages without opening a compose window', async () => {
    await chooseLayout('compact');
    await browser.execute(() => {
      for (const button of document.querySelectorAll('.thread-reader [data-testid="header-toggle"][aria-expanded="true"]')) button.click();
    });
    await browser.waitUntil(async () => (await $$(FOLDED)).length === 2);
    await expandAll();
    expect(await browser.execute(() => !!document.querySelector('[data-testid="compose-modal"]'))).toBe(false);
  });

  it('split selects each message and displays its own body', async () => {
    await chooseLayout('split');
    const seen = [];
    for (let index = 0; index < 2; index++) {
      await browser.execute(i => document.querySelectorAll('.thread-reader-split button[aria-pressed]')[i].click(), index);
      await browser.waitUntil(async () => {
        const text = await bodies();
        return text.includes(CROSS_FOLDER_INBOX_BODY) || text.includes(CROSS_FOLDER_SENT_BODY);
      }, { timeout: 30000 });
      seen.push(await bodies());
      expect(await browser.execute(() => document.querySelectorAll('.thread-reader [data-testid="thread-email-header"]').length)).toBe(1);
    }
    expect(seen.join('\n')).toContain(CROSS_FOLDER_INBOX_BODY);
    expect(seen.join('\n')).toContain(CROSS_FOLDER_SENT_BODY);
    expect(await browser.execute(() => window.__SETTINGS_STORE__.getState().threadReaderLayout)).toBe('split');
  });

  it('newest-first puts the newest message at the start of the reader', async () => {
    await chooseLayout('timeline');
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setThreadSortOrder('newest-first'));
    await browser.waitUntil(async () => browser.execute(() => {
      const scroller = document.querySelector('.thread-reader-content > div');
      return scroller && scroller.scrollTop < 2;
    }));
    await expandAll();
  });

  after(async () => {
    await browser.execute(() => window.__SETTINGS_STORE__.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' }));
  });
});
