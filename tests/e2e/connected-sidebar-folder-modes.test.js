/**
 * E2E: folding and pinning folders, the Tabs folder mode, and Settings > Accounts > Groups with an
 * emoji icon, over the seeded mock-IMAP accounts (luke and vader; see wdio.conf.js).
 *
 * Everything runs through the real controls: the chevron on an account row (account tree), the folder context
 * menu, the Sidebar tab's folder cards, the chip row above the list, and the Groups tab. The
 * settings store is read (and reset between cases) through the e2e seam, never used to do the
 * thing under test. The spec leaves the profile as it found it: folders unfolded and unpinned,
 * the shared layout, no group.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { appDataDir } from './mockImap.js';
import {
  waitForApp, waitForEmails, reloadApp, switchToFolder, folderHeaderText, clickSidebarItem,
  openSettings, closeSettings, clickSettingsNav,
} from './helpers.js';

const LUKE = 'luke@mock.test';
const VADER = 'vader@mock.test';
const GROUP = 'E2E Folks';
const EMOJI = '💼';

const wait = (predicate, message, timeout = 15_000) => browser.waitUntil(predicate, { timeout, interval: 150, timeoutMsg: message });
const accountId = email => browser.mockAccounts.find(account => account.email === email).id;
const settings = (read, ...args) => browser.execute(`return (${read.toString()})(window.__SETTINGS_STORE__.getState(), ...arguments)`, ...args);

/**
 * The folder paths the sidebar draws right now (visible rows only). With an email, only the rows of
 * that account's tree block (the account tree draws one block per account, all with an INBOX).
 */
const folderPaths = email => browser.execute(id => [...document.querySelectorAll(id
  ? `[data-testid="sidebar"] [data-testid="account-tree-folders"][data-account="${id}"] [data-testid="folder-row"][data-path]`
  : '[data-testid="sidebar"] [data-testid="folder-row"][data-path]')]
  .filter(row => row.offsetHeight > 0).map(row => row.dataset.path), email ? accountId(email) : null);

/** The fold chevron on `email`'s account row: true when open, false when folded, null when the row has none. */
const foldState = email => browser.execute(address => {
  for (const row of document.querySelectorAll('[data-testid="sidebar"] .sidebar-account-row')) {
    const open = row.querySelector('.sidebar-account-open');
    if (!open || !(`${open.getAttribute('aria-label')} ${open.title}`).includes(address)) continue;
    const toggle = row.querySelector('[data-testid="fold-toggle"]');
    return toggle ? toggle.getAttribute('aria-expanded') === 'true' : null;
  }
  return null;
}, email);

async function clickFold(email) {
  const clicked = await browser.execute(address => {
    for (const row of document.querySelectorAll('[data-testid="sidebar"] .sidebar-account-row')) {
      const open = row.querySelector('.sidebar-account-open');
      if (!open || !(`${open.getAttribute('aria-label')} ${open.title}`).includes(address)) continue;
      const toggle = row.querySelector('[data-testid="fold-toggle"]');
      if (!toggle) return false;
      toggle.click();
      return true;
    }
    return false;
  }, email);
  assert.equal(clicked, true, `No fold chevron on the ${email} row`);
}

async function clickButton(label, root = '[data-testid="settings-page"]') {
  await wait(() => browser.execute((scope, wanted) => [...document.querySelectorAll(`${scope} button`)].some(button =>
    (button.getAttribute('aria-label') || button.textContent.trim()) === wanted && button.offsetHeight > 0 && !button.disabled), root, label),
  `No enabled button "${label}" in ${root}`);
  await browser.execute((scope, wanted) => {
    const button = [...document.querySelectorAll(`${scope} button`)].find(item =>
      (item.getAttribute('aria-label') || item.textContent.trim()) === wanted && item.offsetHeight > 0 && !item.disabled);
    button.scrollIntoView({ block: 'center', behavior: 'instant' });
    button.click();
  }, root, label);
}

async function pickSidebarFolders(label) {
  await openSettings();
  assert.equal(await clickSettingsNav('Appearance'), true);
  assert.equal(await clickSettingsNav('Sidebar'), true);
  await clickButton(label);
  await wait(() => browser.execute(wanted => [...document.querySelectorAll('[data-testid="settings-page"] button[aria-pressed="true"]')]
    .some(button => button.getAttribute('aria-label') === wanted), label), `${label} was not selected`);
  await closeSettings();
}

/** With an email, the folder in that account's tree block: All Inboxes draws a Sent of its own, with no menu. */
async function folderMenu(path, itemText, email) {
  let seen = null;
  // A redraw of the sidebar under the menu closes it, so it is opened again until the item takes the click.
  await wait(async () => {
    seen = await browser.execute((wanted, text, id) => {
      const items = [...document.querySelectorAll('[data-testid="folder-context-menu"] [role="menuitem"]')];
      const item = items.find(button => (button.textContent || '').trim() === text);
      if (item && !item.disabled && item.getAttribute('aria-disabled') !== 'true') { item.click(); return true; }
      if (items.length) return items.map(button => button.textContent.trim());
      const row = [...document.querySelectorAll(`[data-testid="sidebar"] ${id ? `[data-testid="account-tree-folders"][data-account="${id}"] ` : ''}[data-testid="folder-row"][data-path="${CSS.escape(wanted)}"]`)].find(el => el.offsetHeight > 0);
      if (!row) return `no sidebar row for ${wanted}`;
      const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 8, clientY: box.top + 8 }));
      return 'opened';
    }, path, itemText, email ? accountId(email) : null);
    return seen === true;
  }).catch(() => { throw new Error(`The folder menu never offered "${itemText}", last saw ${JSON.stringify(seen)}`); });
}

// The settings file the app reads back on reload; a reload before the write lands proves nothing.
function diskSettings() {
  try {
    return JSON.parse(readFileSync(join(appDataDir(browser.testDataDir), 'frontend-settings.json'), 'utf8'))['mailvault-settings']?.state;
  } catch { return null; }
}

const hydrated = () => wait(() => browser.execute(() => !!window.__SETTINGS_STORE__?.persist?.hasHydrated?.()), 'Settings did not hydrate after reload');

describe('Sidebar folder modes and groups', function () {
  this.timeout(180_000);

  before(async function () {
    assert.equal(await waitForApp(), 'ready');
    await waitForEmails();
    assert.ok(browser.mockAccounts.length >= 2, 'Two mock accounts are required');
    await browser.execute(() => window.__SETTINGS_STORE__.setState({
      sidebarAccounts: 'list', sidebarFolders: 'shared', foldedAccounts: {}, pinnedFolders: {},
      accountGroups: {}, accountGroupList: [], accountGroupIcons: {}, accountGroupColors: {}, hiddenAccounts: {},
    }));
    await switchToFolder(LUKE, 'INBOX');
  });

  after(async function () {
    await browser.execute(() => window.__SETTINGS_STORE__.setState({
      sidebarFolders: 'shared', foldedAccounts: {}, pinnedFolders: {},
    }));
    await browser.execute(name => window.__SETTINGS_STORE__.getState().deleteAccountGroup(name), GROUP);
  });

  it('account tree: an untouched account starts folded, unfolds and persists as false, the other stays folded', async function () {
    // Open luke's Inbox first: a folded account in the tree lists no folder to find it by.
    await switchToFolder(LUKE, 'INBOX');
    await browser.execute(() => window.__SETTINGS_STORE__.setState({ sidebarFolders: 'tree', foldedAccounts: {}, pinnedFolders: {} }));
    await wait(async () => (await foldState(LUKE)) === false, 'An untouched account in the account tree did not start folded');
    assert.equal(await foldState(VADER), false, 'Vader did not start folded');
    assert.deepEqual(await settings(state => state.foldedAccounts), {}, 'Starting folded must store nothing');
    await wait(async () => (await folderPaths(LUKE)).length === 0, `A folded active account must draw no folders, saw ${JSON.stringify(await folderPaths(LUKE))}`);
    assert.deepEqual(await folderPaths(VADER), [], 'A folded account draws no folders');

    await clickFold(LUKE);
    await wait(async () => (await foldState(LUKE)) === true, 'The chevron did not flip to open');
    await wait(async () => (await folderPaths(LUKE)).includes('Sent'), 'Unfolding luke did not draw his folders');
    assert.deepEqual(await settings(state => state.foldedAccounts), { [accountId(LUKE)]: false });
    assert.equal(await foldState(VADER), false, 'Unfolding luke unfolded vader');
    assert.deepEqual(await folderPaths(VADER), [], 'Vader drew folders after luke unfolded');

    // The whole write, not luke's key alone: opening his Inbox above unfolded the shared layout's folder
    // blocks, so an earlier write on disk already holds that key, next to the All Inboxes one.
    await wait(() => {
      const disk = diskSettings();
      return disk?.sidebarFolders === 'tree' && isDeepStrictEqual(disk.foldedAccounts, { [accountId(LUKE)]: false });
    }, 'The unfold was not written to disk');
    assert.equal(await reloadApp(), 'ready');
    await hydrated();
    assert.deepEqual(await settings(state => state.foldedAccounts), { [accountId(LUKE)]: false }, 'The unfold did not survive a reload');
    await wait(async () => (await foldState(LUKE)) === true && (await folderPaths(LUKE)).includes('Sent'), 'Luke came back folded after a reload');
    assert.equal(await foldState(VADER), false, 'Vader came back unfolded after a reload');

    await clickFold(LUKE);
    await wait(async () => (await foldState(LUKE)) === false && (await folderPaths(LUKE)).length === 0, 'Folding did not hide every folder, the open one included');
    assert.deepEqual(await settings(state => state.foldedAccounts), { [accountId(LUKE)]: true });
  });

  it('account tree: a folded account hides its pinned folder too', async function () {
    // luke is folded (previous case); unfold, pin from the menu, fold again.
    await clickFold(LUKE);
    await wait(async () => (await folderPaths(LUKE)).includes('Sent'), 'Unfolding did not bring the folders back');
    await folderMenu('Sent', 'Pin folder', LUKE);
    await wait(async () => Object.hasOwn(await settings(state => state.pinnedFolders), accountId(LUKE)), 'Pin folder did not reach the settings store');
    assert.deepEqual(await settings((state, id) => state.pinnedFolders[id], accountId(LUKE)), ['Sent']);
    assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="sidebar"] [data-testid="folder-row"][data-path="Sent"] [data-testid="folder-pin"]')), true, 'The pinned folder shows no pin');

    await clickFold(LUKE);
    await wait(async () => (await foldState(LUKE)) === false, 'The chevron did not flip to folded');
    await wait(async () => (await folderPaths(LUKE)).length === 0, `A folded account must draw no folders, saw ${JSON.stringify(await folderPaths(LUKE))}`);

    await clickFold(LUKE);
    await wait(async () => (await folderPaths(LUKE)).length > 2, 'Unfolding did not bring the other folders back');
    await folderMenu('Sent', 'Unpin folder', LUKE);
    await wait(async () => !(await settings((state, id) => state.pinnedFolders[id], accountId(LUKE)))?.length, 'Unpin folder did not clear the pin');
  });

  it('outside the account tree the account rows carry no fold chevron; the folder block starts folded on selection and opens from its own chevron', async function () {
    await browser.execute(() => window.__SETTINGS_STORE__.setState({ sidebarFolders: 'shared', foldedAccounts: {} }));
    await switchToFolder(LUKE, 'INBOX');
    assert.equal(await foldState(LUKE), null, 'A shared-mode account row grew a fold chevron');
    assert.equal(await foldState(VADER), null, 'A shared-mode account row grew a fold chevron');

    // The block's own fold: the folder block's chevron, not one on an account or All Inboxes row.
    const headingToggle = 'return [...document.querySelectorAll(\'[data-testid="sidebar"] [data-testid="fold-toggle"]\')].find(item => !item.closest(\'.sidebar-account-row, .sidebar-unified-wrap\'))';
    const heading = () => browser.execute(`const toggle = (() => { ${headingToggle} })(); return toggle ? toggle.getAttribute('aria-expanded') : null;`);
    const clickHeading = () => browser.execute(`(() => { ${headingToggle} })().click()`);
    assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="folder-selector"] h2')), false, 'The Folders title is back');
    // switchToFolder opened the block to click Inbox; selecting the account again folds it, Inbox included.
    await clickSidebarItem(LUKE);
    await wait(async () => (await heading()) === 'false' && (await folderPaths()).length === 0, 'Selecting the account did not fold its folders');
    await clickHeading();
    await wait(async () => (await heading()) === 'true' && (await folderPaths()).includes('Sent'), 'The chevron did not unfold the block');
    assert.equal((await settings(state => state.foldedAccounts))[accountId(LUKE)], false, 'The unfold was not stored');
    await clickHeading();
    await wait(async () => (await heading()) === 'false' && !(await folderPaths()).includes('Sent'), 'The chevron did not fold the block');
    await clickHeading();
    await wait(async () => (await folderPaths()).includes('Sent'), 'The chevron did not unfold the block again');
  });

  it('Tabs mode draws the folders as chips above the list, and a chip opens its folder', async function () {
    await folderMenu('Sent', 'Pin folder');
    await pickSidebarFolders('Tabs');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="folder-tabs"]')), 'The chip row did not appear');
    assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="sidebar"] [data-testid="folder-row"]')), false,
      'Tabs mode still lists the folders in the sidebar');

    const chips = await browser.execute(() => [...document.querySelectorAll('[data-testid="folder-tabs"] .folder-tab')].map(chip => chip.textContent.trim()));
    assert.ok(chips.length >= 2, `Expected Inbox and Sent chips, saw ${JSON.stringify(chips)}`);
    assert.ok(/^inbox/i.test(chips[0]), `Inbox is not the first chip: ${JSON.stringify(chips)}`);
    assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="folder-tabs"] [data-testid="folder-pin"]')), true, 'The pinned chip shows no pin');

    const clicked = await browser.execute(() => {
      const chip = [...document.querySelectorAll('[data-testid="folder-tabs"] .folder-tab')].find(item => /^sent/i.test(item.textContent.trim()));
      if (!chip) return false;
      chip.click();
      return true;
    });
    assert.equal(clicked, true, 'No Sent chip');
    await wait(async () => (await folderHeaderText()).toLowerCase() === 'sent', 'Clicking the Sent chip did not open Sent');
    assert.equal(await browser.execute(() => window.__MAIL_STORE__.getState().activeMailbox), 'Sent');
    assert.equal(await browser.execute(() => document.querySelector('[data-testid="folder-tabs"] .folder-tab[aria-current="true"]')?.textContent.trim().toLowerCase().startsWith('sent')), true);

    // The ⋯ button opens every folder and closes again.
    await clickButton('All folders', '[data-testid="folder-tabs"]');
    await wait(() => browser.execute(() => !!document.querySelector('.folder-tabs-panel [data-testid="folder-row"]')), 'The ⋯ panel did not list the folders');
    await clickButton('Close folder list', '.folder-tabs-panel');
    await wait(() => browser.execute(() => !document.querySelector('.folder-tabs-panel [data-testid="folder-row"]')), 'The ⋯ panel did not close');

    await pickSidebarFolders('With accounts');
    await wait(() => browser.execute(() => !document.querySelector('[data-testid="folder-tabs"]')), 'The chip row stayed in another mode');
    await switchToFolder(LUKE, 'INBOX');
    await folderMenu('Sent', 'Unpin folder');
    await wait(async () => !(await settings((state, id) => state.pinnedFolders[id], accountId(LUKE)))?.length, 'Unpin folder did not clear the pin');
  });

  it('creates a group with an emoji icon, puts both accounts in it, and the sidebar header wears the emoji', async function () {
    await openSettings();
    assert.equal(await clickSettingsNav('Accounts'), true);
    await wait(() => browser.execute(() => [...document.querySelectorAll('[data-testid="settings-page"] [role="tab"]')]
      .some(tab => tab.textContent.trim() === 'Groups' && tab.offsetHeight > 0)), 'Accounts has no Groups tab');
    assert.equal(await clickSettingsNav('Groups'), true);

    await clickButton('New group');
    await browser.execute(name => {
      const input = [...document.querySelectorAll('[data-testid="settings-page"] input[aria-label="Group name"]')].find(item => item.offsetHeight > 0);
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }, GROUP);
    await wait(() => browser.execute(name => !!document.querySelector(`[data-testid="settings-page"] [role="group"][aria-label="${name}"]`), GROUP), 'The new group row did not appear');
    assert.ok((await settings(state => state.accountGroupList)).includes(GROUP), 'The group was not registered while empty');

    await clickButton(`Change icon: ${GROUP}`);
    await clickButton(EMOJI);
    await wait(async () => (await settings(state => Object.values(state.accountGroupIcons))).includes(EMOJI), 'The emoji did not reach the settings store');
    await wait(() => browser.execute(() => !document.querySelector('.groups-picker')), 'Picking an emoji left the picker open');

    for (const email of [LUKE, VADER]) {
      const opened = await browser.execute(address => {
        const row = [...document.querySelectorAll('[data-testid="settings-page"] .groups-member')]
          .find(item => item.textContent.toLowerCase().includes(address.toLowerCase()));
        const move = row?.querySelector('.groups-move');
        move?.click();
        return !!move;
      }, email);
      assert.equal(opened, true, `No Move to list for ${email}`);
      await wait(() => browser.execute(name => {
        const option = [...document.querySelectorAll('[role="option"]')].find(item => item.textContent.includes(name));
        option?.click();
        return !!option;
      }, GROUP), `Move to does not offer ${GROUP}`);
      await wait(async () => (await settings(state => state.accountGroups))[accountId(email)] === GROUP, `${email} did not join the group`);
    }
    await wait(async () => {
      const groups = await settings(state => state.accountGroups);
      return groups[accountId(LUKE)] === GROUP && groups[accountId(VADER)] === GROUP;
    }, 'Both accounts did not join the group');
    await closeSettings();

    await wait(() => browser.execute((name, emoji) => {
      const group = document.querySelector(`.sidebar-account-list [role="group"][aria-label="${name}"]`);
      return !!group && (group.querySelector('.sidebar-group-row')?.textContent || '').includes(emoji);
    }, GROUP, EMOJI), 'The sidebar group header does not show the emoji');

    // Clean up through the real control: delete the group, accounts become ungrouped.
    await openSettings();
    assert.equal(await clickSettingsNav('Accounts'), true);
    assert.equal(await clickSettingsNav('Groups'), true);
    await clickButton(`Edit group: ${GROUP}`);
    await clickButton(`Delete group ${GROUP}`);
    await clickButton('Delete', '[role="alertdialog"]');
    await wait(async () => !(await settings(state => state.accountGroupList)).includes(GROUP), 'Delete did not remove the group');
    assert.deepEqual(await settings(state => state.accountGroups), {});
    await closeSettings();
  });
});
