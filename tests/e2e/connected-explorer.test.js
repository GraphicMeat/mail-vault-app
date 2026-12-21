import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appDataDir } from './mockImap.js';
import { waitForApp, reloadApp, waitForEmails, switchToFolder } from './helpers.js';
import { setListView, setListSwitch } from './listTools.js';
import { readSelect, setSelect } from './selects.js';

const LUKE = '11111111-1111-4111-8111-111111111111';
const ROW = '[data-testid="explorer-view"] [data-testid="email-row"]';
// Date detail's button carries no name of its own; its field is the second one behind More.
const DATE_DETAIL = '.explorer-controls > label:nth-of-type(2) .review-field';

const wait = (predicate, message) => browser.waitUntil(predicate, { timeout: 20000, interval: 150, timeoutMsg: message });
function diskSettings() {
  try { return JSON.parse(readFileSync(join(appDataDir(browser.testDataDir), 'frontend-settings.json'), 'utf8'))['mailvault-settings']?.state; }
  catch { return null; }
}
// A checkbox is a drawn label over a hidden input: the label is what must be
// reachable, and its input (`control`) takes the click.
const reach = selector => browser.execute(sel => {
  const node = document.querySelector(sel);
  if (!node || node.disabled || node.closest('[hidden], [inert]')) return false;
  node.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  const r = node.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  if (hit !== node && !node.contains(hit)) return false;
  const target = node.control || node;
  target.focus(); target.click(); return true;
}, selector);
async function click(selector) {
  assert.equal(await reach(selector), true, `Control is reachable: ${selector}`);
}
/** Browse by and Date detail sit behind More, at the end of the path. */
async function openOptions() {
  const shown = () => browser.execute(() => !!document.querySelector('.explorer-controls:not([hidden])'));
  if (!(await shown())) await click('[data-testid="explorer-options"]');
  await wait(shown, 'More shows the Explorer options');
}
async function choose(value) {
  await openOptions();
  assert.equal(await setSelect('[data-testid="explorer-grouping"]', value), true);
  await wait(() => browser.execute(value => document.querySelector('[data-testid="explorer-view"]')?.dataset.grouping === value, value), `Grouping ${value}`);
}
const groups = () => browser.execute(() => [...document.querySelectorAll('[data-testid="explorer-group-row"]')].map(e => ({ label: e.dataset.label, text: e.textContent })));
async function openFirst() {
  await wait(async () => (await groups()).length > 0, 'Expected Explorer groups');
  // A dropdown just answered covers the rows until it has closed.
  await wait(() => reach('[data-testid="explorer-group-open"]'), 'The first group can be opened');
}
/** Open the first message row. A click right after the rows appear can be lost, so it is repeated until one takes. */
async function openFirstRow(opened, message) {
  const picked = () => browser.execute(() => !!window.__MAIL_STORE__.getState().selectedEmailId);
  await wait(async () => {
    if (await picked()) return true;
    await click(ROW);
    return picked();
  }, 'A click on a message row opens it');
  await wait(opened, message);
}
async function enter() {
  await setListView('Explorer');
  await wait(() => browser.execute(() => !!document.querySelector('[data-testid="explorer-view"]')), 'Explorer appears');
}

describe('Explorer in the native mailbox', function () {
  this.timeout(90000);
  before(async () => { await waitForApp(); await waitForEmails(); });
  beforeEach(async () => {
    await browser.execute(() => {
      const settings = window.__SETTINGS_STORE__.getState();
      settings.setEmailListView?.('list');
      settings.setExplorerGrouping?.('date');
      settings.setExplorerDateDepth?.('month');
      window.__SETTINGS_STORE__.setState({ explorerPaths: {} });
      settings.setEmailListGrouping('chronological');
      settings.setThreadMode('flat');
      settings.setLayoutMode('three-column');
      const mail = window.__MAIL_STORE__.getState();
      window.__SEARCH_STORE__.getState().clearSearch(); mail.clearSelection(); mail.closeEmail();
      if (mail.unreadOnly) mail.toggleUnreadOnly();
    });
    // The app opens in All Inboxes, and a case can leave another folder open.
    if (!await browser.execute((luke) => {
      const s = window.__MAIL_STORE__.getState();
      return s.activeAccountId === luke && s.activeMailbox === 'INBOX' && !s.unifiedInbox;
    }, LUKE)) await switchToFolder('luke@mock.test', 'INBOX');
    await waitForEmails();
  });
  after(async () => { await browser.execute(() => { const s=window.__SETTINGS_STORE__.getState(); s.setEmailListView?.('list'); s.setLayoutMode('three-column'); window.__MAIL_STORE__.getState().clearSelection(); }); });

  it('opens Explorer through its real control and preserves the normal list mode', async () => {
    await enter();
    assert.ok((await groups()).length > 0);
    assert.equal(await browser.execute(() => document.querySelector('[data-testid="thread-mode-toggle"]') !== null), false);
    await setListView('List');
    assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="explorer-view"]')), false);
    assert.equal(await browser.execute(() => window.__SETTINGS_STORE__.getState().threadMode), 'flat');
    assert.ok(await browser.execute(() => document.querySelectorAll('[data-testid="email-row"]').length > 0));
  });

  it('hides Back at the root and does not move keyboard focus after pointer navigation', async () => {
    await enter();
    assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="explorer-back"]')), false,
      'The main folder has no Back action');
    // Driver clicks synthesize events; deliberately do not use the helper's
    // .focus() here, which would turn a pointer check into keyboard navigation.
    const pointerClick = async selector => {
      assert.equal(await browser.execute(sel => {
        const button = document.querySelector(sel);
        if (!button || button.disabled) return false;
        button.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        const r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        if (!button.contains(hit)) return false;
        const at = { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
        button.dispatchEvent(new PointerEvent('pointerdown', { ...at, pointerType: 'mouse' }));
        button.dispatchEvent(new MouseEvent('mousedown', at));
        button.dispatchEvent(new MouseEvent('mouseup', at));
        button.dispatchEvent(new MouseEvent('click', { ...at, detail: 1 }));
        return true;
      }, selector), true, `Pointer target is reachable: ${selector}`);
    };
    await pointerClick('[data-testid="explorer-group-open"]');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="explorer-back"]')), 'Nested folder has Back');
    const focus = await browser.execute(() => {
      const back = document.querySelector('[data-testid="explorer-back"]');
      return { focused: document.activeElement === back, outline: getComputedStyle(back).outlineStyle };
    });
    assert.equal(focus.focused, false, 'Pointer navigation must not programmatically focus Back');
    assert.equal(focus.outline, 'none', 'Pointer navigation has no keyboard outline');
    await pointerClick('[data-testid="explorer-back"]');
    await wait(() => browser.execute(() => !document.querySelector('[data-testid="explorer-back"]')), 'Returning to main folder removes Back');

    // Exercise the existing keyboard navigation handler independently.
    await browser.execute(() => {
      const group = document.querySelector('[data-testid="explorer-group-open"]');
      group.focus();
      // React Aria starts the press on key down and acts on key up.
      group.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      group.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    });
    await wait(() => browser.execute(() => document.activeElement?.matches('[data-testid="explorer-back"]')), 'Keyboard navigation restores focus to Back');
    await browser.execute(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true })));
    await wait(() => browser.execute(() => !document.querySelector('[data-testid="explorer-back"]')
      && document.activeElement?.matches('.explorer-crumb')), 'Keyboard Back at root focuses the surviving breadcrumb');
    console.log('[explorer] Pointer and keyboard checks exercise native WebView handlers; they do not claim trusted OS input.');
  });

  it('browses date groups and opens a real message in the existing reader', async () => {
    await enter(); await openFirst(); await openFirst();
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="explorer-view"] [data-testid="email-row"]')), 'Month has message rows');
    const uid = await browser.execute(() => Number(document.querySelector('[data-testid="explorer-view"] [data-testid="email-row"]').dataset.uid));
    await openFirstRow(() => browser.execute(uid => window.__MAIL_STORE__.getState().selectedEmail?.uid === uid, uid), 'Reader loads selected message');
    assert.ok(await browser.execute(row => !!document.querySelector(`${row} [data-testid="msg-state-icon"]`), ROW));
    await click('[data-testid="explorer-back"]');
    assert.ok((await groups()).length > 0);
  });

  it('selects every email in a sender group through its checkbox', async () => {
    await enter(); await choose('sender');
    const target = await browser.execute(() => {
      const row = document.querySelector('[data-testid="explorer-group-row"]');
      const address = row.dataset.detail;
      const s = window.__MAIL_STORE__.getState();
      // A selection key names the account and the folder too.
      const expected = s.sortedEmails.filter(e => e.from?.address?.trim().toLowerCase() === address).map(e => `${e._accountId || s.activeAccountId}:${e._mailbox || s.activeMailbox}:${e.uid}`).sort();
      return { address, expected };
    });
    assert.ok(target.expected.length > 0);
    await click('[data-testid="explorer-group-row"] .review-check');
    assert.deepEqual(await browser.execute(() => [...window.__MAIL_STORE__.getState().selectedEmailIds].sort()), target.expected);
    await click('[data-testid="explorer-group-row"] .review-check');
    assert.equal(await browser.execute(() => window.__MAIL_STORE__.getState().selectedEmailIds.size), 0);
  });

  it('adds day groups only when requested', async () => {
    await enter();
    await openOptions();
    assert.deepEqual((await readSelect(DATE_DETAIL))?.options, ['month', 'day']);
    assert.equal(await setSelect(DATE_DETAIL, 'day'), true);
    await wait(() => browser.execute(() => window.__SETTINGS_STORE__.getState().explorerDateDepth === 'day'), 'Date detail is set to day');
    await openFirst(); await openFirst();
    assert.ok((await groups()).length > 0);
    await openFirst();
    assert.ok(await browser.execute(() => document.querySelectorAll('[data-testid="explorer-view"] [data-testid="email-row"]').length > 0));
  });

  it('browses conversations and opens the complete thread', async () => {
    await enter(); await choose('conversation'); await openFirst(); await openFirst(); await openFirst();
    await click('[data-testid="explorer-open-thread"]');
    await wait(() => browser.execute(() => !!window.__MAIL_STORE__.getState().selectedThread), 'Full conversation opens');
    assert.ok(await browser.execute(() => window.__MAIL_STORE__.getState().selectedThread.emails.length > 0));
  });

  it('filters the current group and keeps the path while filtering unread', async () => {
    await enter(); await openFirst(); await openFirst();
    const path = await browser.execute(() => document.querySelector('[aria-label="Explorer path"]').textContent);
    await setListSwitch('Unread', true);
    assert.equal(await browser.execute(() => window.__MAIL_STORE__.getState().unreadOnly), true);
    assert.equal(await browser.execute(() => document.querySelector('[aria-label="Explorer path"]').textContent), path);
    await browser.execute(() => {
      const input = document.querySelector('[data-testid="explorer-search"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'No such explorer subject 987654');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await wait(() => browser.execute(() => document.querySelector('[data-testid="explorer-empty"]')?.textContent.includes('No matching emails')), 'Local search narrows current group');
    assert.equal(await browser.execute(() => document.querySelector('[aria-label="Explorer path"]').textContent), path);
  });

  it('restores the selected view, grouping and path after a webview reload', async () => {
    await enter(); await choose('sender'); await openFirst();
    const path = await browser.execute(() => document.querySelector('[aria-label="Explorer path"]').textContent);
    const paths = await browser.execute(() => window.__SETTINGS_STORE__.getState().explorerPaths);
    await wait(() => { const s = diskSettings(); return s?.emailListView === 'explorer' && s.explorerGrouping === 'sender' && JSON.stringify(s.explorerPaths) === JSON.stringify(paths); }, 'Explorer settings written to disk');
    await reloadApp();
    await wait(() => browser.execute(() => window.__SETTINGS_STORE__?.persist.hasHydrated()), 'Settings hydrated after reload');
    await wait(() => browser.execute(() => document.querySelector('[data-testid="explorer-view"]')?.dataset.grouping === 'sender'), 'Explorer preference restored');
    // Launch opens All Inboxes, and each mailbox remembers a path of its own.
    await wait(() => browser.execute(() => window.__MAIL_STORE__.getState().activeMailbox === 'UNIFIED'), 'Launch opened All Inboxes');
    await browser.execute(luke => window.__MAIL_STORE__.getState().activateAccount(luke, 'INBOX'), LUKE);
    await wait(() => browser.execute(path => document.querySelector('[aria-label="Explorer path"]')?.textContent === path, path), 'Explorer path restored after headers load');
  });

  it('keeps controls and rows inside narrow and stacked list panes', async () => {
    await enter();
    for (const layout of ['three-column', 'two-column']) {
      await browser.execute(layout => { const s=window.__SETTINGS_STORE__.getState(); s.setLayoutMode(layout); s.setListPaneSize(320); s.setListPaneHeight(320); }, layout);
      await browser.pause(250);
      const geometry = await browser.execute(() => {
        const root = document.querySelector('[data-testid="explorer-view"]');
        const r = root.getBoundingClientRect();
        return { display: getComputedStyle(root).display, rowViewport: root.querySelector('.explorer-scroll').clientHeight, width: r.width, overflow: root.scrollWidth > root.clientWidth + 1, escaped: [...root.querySelectorAll('select,input,button')].filter(e => e.offsetWidth && e.getBoundingClientRect().right > r.right + 1).map(e=>e.getAttribute('aria-label') || e.textContent) };
      });
      assert.equal(geometry.display, 'flex', 'Explorer stylesheet loaded');
      assert.ok(geometry.rowViewport >= 56, `Rows have usable height: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.width > 0); assert.equal(geometry.overflow, false); assert.deepEqual(geometry.escaped, []);
      await openFirst(); await openFirst();
      await click(ROW);
      await click('[data-testid="explorer-back"]'); await click('[data-testid="explorer-back"]');
    }
    if (process.env.E2E_EXPLORER_SCREENSHOTS) {
      await browser.execute(() => { const s=window.__SETTINGS_STORE__.getState(); s.setLayoutMode('three-column'); s.setListPaneSize(440); });
      await choose('sender');
      process.env.SHOTS_APP_BINARY = process.env.TAURI_APP_BINARY || resolve('target/debug/mailvault');
      process.env.SHOTS_OUT = '/tmp/mv-explorer-shots';
      const { capture } = await import('../../scripts/screenshots/capture.js');
      capture('explorer-sender');
    }
  });

  it('labels partial groups and loads the next page explicitly', async () => {
    await enter();
    await browser.execute(async () => { await window.__MAIL_STORE__.getState().activateAccount('22222222-2222-4222-8222-222222222222', 'INBOX'); });
    await wait(() => browser.execute(() => { const s=window.__MAIL_STORE__.getState(); return !s.loading && s.sortedEmails.length > 0 && s.totalEmails === 700; }), 'Large mailbox loaded its first window');
    const before = await browser.execute(() => window.__MAIL_STORE__.getState().sortedEmails.length);
    assert.ok(before < 700, `Fixture must be partial, got ${before}`);
    assert.ok(await browser.execute(() => document.querySelector('[data-testid="explorer-partial"]')?.textContent.includes('loaded emails')));
    await browser.execute(() => [...document.querySelectorAll('[data-testid="explorer-view"] button')].find(e=>e.textContent.trim()==='Load more emails').click());
    await wait(() => browser.execute(before => window.__MAIL_STORE__.getState().sortedEmails.length > before, before), 'Explicit loading grows groups');
    await browser.execute(() => {
      const settings = window.__SETTINGS_STORE__.getState();
      settings.setLayoutMode('two-column'); settings.setListPaneHeight(320);
      const input = document.querySelector('[data-testid="explorer-search"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Vader message');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="explorer-view"] [data-testid="email-row"]')), 'Virtualized message results appear');
    await browser.execute(() => {
      document.querySelector('.mail-list button[aria-label="Filters and view"]').focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    let keyboardState;
    await wait(async () => {
      keyboardState = await browser.execute(() => {
        const focus = document.activeElement;
        const rect = focus.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        const root = document.querySelector('[data-testid="explorer-view"]');
        const scroller = root.querySelector('.explorer-scroll');
        const mail = window.__MAIL_STORE__.getState();
        const readerLoaded = !!mail.selectedEmail && !mail.loadingEmail;
        return { reachable: readerLoaded && focus.hasAttribute('data-explorer-index') && !!hit && focus.contains(hit) && !!mail.selectedEmailId,
          focus: focus.tagName, index: focus.dataset.explorerIndex, key: focus.dataset.explorerKey,
          selected: mail.selectedEmailId, readerLoaded, hit: hit?.className,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          root: { height: root.clientHeight, top: root.getBoundingClientRect().top, scroll: root.scrollTop },
          inner: { height: scroller.clientHeight, top: scroller.getBoundingClientRect().top, scroll: scroller.scrollTop } };
      });
      return keyboardState.reachable;
    }, 'Keyboard navigation reveals the active virtual row below short-pane controls')
      .catch(error => { throw new Error(`${error.message}: ${JSON.stringify(keyboardState)}`); });
  });

  it('keeps cross-account selection and message opening distinct in All Inboxes', async () => {
    await enter();
    // Seed the third fixture's headers too, so the selection snapshot does not
    // depend on whether its background sync arrived before this test began.
    await browser.execute(async () => {
      const mail = window.__MAIL_STORE__.getState();
      await mail.activateAccount('33333333-3333-4333-8333-333333333333', 'INBOX');
      await mail.setUnifiedInbox(true);
    });
    await wait(() => browser.execute(() => { const s=window.__MAIL_STORE__.getState(); return s.activeMailbox === 'UNIFIED' && new Set(s.sortedEmails.map(e=>e._accountId)).size === 3; }), 'All fixture accounts are present');
    const expected = await browser.execute(() => window.__MAIL_STORE__.getState().sortedEmails.map(e=>`${e._accountId}:${e._mailbox}:${e.uid}`).sort());
    await click('[data-testid="explorer-view"] .explorer-summary .review-check');
    assert.deepEqual(await browser.execute(() => [...window.__MAIL_STORE__.getState().selectedEmailIds].sort()), expected);
    await browser.execute(() => {
      window.__MAIL_STORE__.getState().clearSelection();
      const input=document.querySelector('[data-testid="explorer-search"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Vader message');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    });
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="explorer-view"] [data-testid="email-row"]')), 'Search shows account two mail');
    await openFirstRow(() => browser.execute(() => window.__MAIL_STORE__.getState().selectedEmail?._accountId === '22222222-2222-4222-8222-222222222222'), 'Reader opens the correct account');
  });
});
