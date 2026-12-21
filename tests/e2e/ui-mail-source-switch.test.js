/**
 * E2E: where the mail source (All mail / Server / Vault) is chosen. The message list picks it in
 * its "Filters and view" sheet, under Location, in every sidebar folder layout; the chat view has
 * a switch in its header. The sidebar, the account tree and the Tabs "..." panel draw neither.
 * (UI-only.)
 *
 * Real controls only: ui-* specs run in CI's headless build, which has no VITE_E2E store seam.
 * Folder layout and mail view change through Settings > Appearance (Sidebar, Window), the way
 * connected-sidebar-folder-modes and ui-layout-views drive them. Every session has the seeded
 * mock accounts (wdio.conf.js), so the list header is on screen. The spec puts back the folder
 * layout, the account layout, the mail view, the source and the settings tier it found.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { waitForApp, openSettings, closeSettings, clickSettingsNav } from './helpers.js';

const en = JSON.parse(readFileSync(new URL('../../src/i18n/locales/en.json', import.meta.url), 'utf8'));
const L = (key) => {
  if (typeof en[key] !== 'string') throw new Error(`en.json has no ${key}`);
  return en[key];
};

const SETTINGS = '[data-testid="settings-page"]';
const SWITCH = `${SETTINGS} nav.settings-navigation .settings-mode-toggle [role="switch"]`;
const GROUP = `[role="toolbar"][aria-label="${L('sidebar.mailSource')}"]`;
const HEADER = '[data-testid="email-list-header"]';
const SHEET = 'dialog.desk-sheet[open]';
const CHAT = '[data-testid="chat-view"]';
const SIDEBAR = '[data-testid="sidebar"]';
const SOURCES = { all: L('sidebar.allMail'), server: L('sidebar.viewServer'), local: L('sidebar.viewVault') };
const FOLDER_LAYOUTS = {
  shared: L('workspace.sidebarFoldersShared'), separate: L('workspace.sidebarFoldersSeparate'), nested: L('workspace.sidebarFoldersNested'),
  pinned: L('workspace.sidebarFoldersPinned'), smart: L('workspace.sidebarFoldersSmart'), tabs: L('workspace.sidebarFoldersTabs'),
  tree: L('workspace.sidebarFoldersTree'),
};
const ACCOUNT_LIST = L('workspace.sidebarAccountsList');
const ACCOUNT_LAYOUTS = [ACCOUNT_LIST, L('workspace.sidebarAccountsSwitcher')];

const wait = (predicate, message, timeout = 15_000) => browser.waitUntil(predicate, { timeout, interval: 150, timeoutMsg: message });

/** Where the switch is drawn right now: visible groups in the list header, chat view, sidebar, and anywhere. */
const where = () => browser.execute((group, scopes) => {
  const shown = (el) => el.offsetHeight > 0 && getComputedStyle(el).visibility !== 'hidden';
  const inScope = (sel) => [...document.querySelectorAll(`${sel} ${group}`)].filter(shown).length;
  return {
    header: inScope(scopes.header),
    chat: inScope(scopes.chat),
    sidebar: document.querySelectorAll(`${scopes.sidebar} ${group}`).length,
    legacy: document.querySelectorAll('[data-testid="sidebar-source"]').length,
    total: [...document.querySelectorAll(group)].filter(shown).length,
  };
}, GROUP, { header: HEADER, chat: CHAT, sidebar: SIDEBAR });

/** aria-pressed of each source button in the visible switch inside `scope`: { all, server, local }. */
const pressed = (scope) => browser.execute((sel, group) => {
  const root = [...document.querySelectorAll(`${sel} ${group}`)].find((el) => el.offsetHeight > 0);
  if (!root) return null;
  return Object.fromEntries([...root.querySelectorAll('button[data-source]')]
    .map((button) => [button.dataset.source, button.getAttribute('aria-pressed') === 'true']));
}, scope, GROUP);

/** The source buttons' accessible names inside `scope`, by data-source. */
const names = (scope) => browser.execute((sel, group) => {
  const root = [...document.querySelectorAll(`${sel} ${group}`)].find((el) => el.offsetHeight > 0);
  return root ? Object.fromEntries([...root.querySelectorAll('button[data-source]')]
    .map((button) => [button.dataset.source, button.getAttribute('aria-label')])) : null;
}, scope, GROUP);

async function pickSource(scope, source) {
  const clicked = await browser.execute((sel, group, id) => {
    const root = [...document.querySelectorAll(`${sel} ${group}`)].find((el) => el.offsetHeight > 0);
    const button = root?.querySelector(`button[data-source="${id}"]`);
    if (!button) return false;
    button.click();
    return true;
  }, scope, GROUP, source);
  assert.equal(clicked, true, `No ${source} button in the switch in ${scope}`);
  await wait(async () => {
    const state = await pressed(scope);
    return !!state && Object.entries(state).every(([id, on]) => on === (id === source));
  }, `${SOURCES[source]} did not become the only pressed source in ${scope} (saw ${JSON.stringify(await pressed(scope))})`);
}

/** Click a visible, enabled button inside `root` by its aria-label (or text). */
async function clickButton(label, root = SETTINGS) {
  await wait(() => browser.execute((scope, wanted) => [...document.querySelectorAll(`${scope} button`)].some((button) =>
    (button.getAttribute('aria-label') || button.textContent.trim()) === wanted && button.offsetHeight > 0 && !button.disabled), root, label),
  `No enabled button "${label}" in ${root}`);
  await browser.execute((scope, wanted) => {
    const button = [...document.querySelectorAll(`${scope} button`)].find((item) =>
      (item.getAttribute('aria-label') || item.textContent.trim()) === wanted && item.offsetHeight > 0 && !item.disabled);
    button.scrollIntoView({ block: 'center', behavior: 'instant' });
    button.click();
  }, root, label);
}

/** Of `labels`, the one whose sidebar layout card is pressed in Settings > Appearance > Sidebar. */
const pressedChoice = (labels) => browser.execute((sel, wanted) => {
  const button = [...document.querySelectorAll(`${sel} .sidebar-layout-choice[aria-pressed="true"]`)]
    .find((item) => wanted.includes(item.getAttribute('aria-label')));
  return button ? button.getAttribute('aria-label') : null;
}, SETTINGS, labels);

/** Is this Settings segment (Appearance > Window) pressed? */
const segmentPressed = (label) => browser.execute((text) => [...document.querySelectorAll('[data-testid="settings-page"] .settings-segments button')]
  .some((button) => button.offsetHeight > 0 && button.textContent.trim() === text && button.getAttribute('aria-checked') === 'true'), label);

async function clickSegment(label) {
  const clicked = await browser.execute((text) => {
    const button = [...document.querySelectorAll('[data-testid="settings-page"] .settings-segments button')]
      .find((item) => item.offsetHeight > 0 && !item.disabled && item.textContent.trim() === text);
    if (!button) return false;
    button.scrollIntoView({ behavior: 'instant', block: 'center' });
    button.click();
    return true;
  }, label);
  assert.equal(clicked, true, `No "${label}" segment in Settings`);
  await wait(() => segmentPressed(label), `"${label}" was not selected`);
}

async function openAppearance(tabKey) {
  await openSettings();
  assert.equal(await clickSettingsNav(L('settings.appearance.appearance')), true, 'Appearance did not open');
  assert.equal(await clickSettingsNav(L(tabKey)), true, `Appearance has no ${L(tabKey)} tab (is Settings in Advanced?)`);
}

async function pickLayout(label) {
  await clickButton(label);
  await wait(() => browser.execute((sel, wanted) => [...document.querySelectorAll(`${sel} button:is([aria-pressed="true"],[role="radio"][aria-checked="true"])`)]
    .some((button) => button.getAttribute('aria-label') === wanted), SETTINGS, label), `${label} was not selected`);
}

async function pickSidebarFolders(label) {
  await openAppearance('settings.appearance.section.sidebar');
  // The account tree needs the account list.
  if (label === FOLDER_LAYOUTS.tree && (await pressedChoice(ACCOUNT_LAYOUTS)) !== ACCOUNT_LIST) await pickLayout(ACCOUNT_LIST);
  await pickLayout(label);
  await closeSettings();
}

async function pickMailView(label) {
  await openAppearance('settings.appearance.section.window');
  if (!(await segmentPressed(label))) await clickSegment(label);
  await closeSettings();
}

/** The buttons of the open sheet's body and footer: text, whether pressed. Null when no sheet is open. */
const sheetButtons = () => browser.execute((sel) => {
  const sheet = document.querySelector(sel);
  return sheet ? [...sheet.querySelectorAll('.desk-sheet-body button, footer button')]
    .map((button) => ({ text: button.textContent.trim(), pressed: button.getAttribute('aria-pressed') })) : null;
}, SHEET);

/** Click the open sheet's button whose text starts with `text`, once it is there. */
const clickInSheet = (text) => wait(() => browser.execute((sel, wanted) => {
  const button = [...document.querySelectorAll(`${sel} :is(.desk-sheet-body, footer) button`)]
    .find((item) => item.textContent.trim().startsWith(wanted));
  button?.click();
  return !!button;
}, SHEET, text), `The Filters and view sheet has no "${text}"`);

/** Open "Filters and view" on its Location page, from the list's header. */
async function openLocation() {
  await clickButton('Filters and view', HEADER);
  await clickInSheet('Location');
  await wait(async () => (await sheetButtons())?.filter((button) => button.pressed !== null).length === 3,
    `Location does not list three sources (${JSON.stringify(await sheetButtons())})`);
}

/** Leave the sheet by its own button: "Show N emails" applies what is chosen. */
async function applySheet() {
  await clickInSheet('Show ');
  await wait(async () => (await sheetButtons()) === null, 'Filters and view did not close');
}

/** The source chip over the list ("Vault", "Server"), or null for All mail, which has none. */
const sourceChip = () => browser.execute((labels) => [...document.querySelectorAll('.desk-active button')]
  .filter((button) => button.offsetHeight > 0).map((button) => button.textContent.trim())
  .find((text) => labels.includes(text)) || null, Object.values(SOURCES));

/** Pick a source in the list, and see the list say so. */
async function pickListSource(source) {
  await openLocation();
  await clickInSheet(SOURCES[source]);
  await applySheet();
  const chip = source === 'all' ? null : SOURCES[source];
  await wait(async () => (await sourceChip()) === chip,
    `${SOURCES[source]} did not become the list's source (its chip reads ${JSON.stringify(await sourceChip())})`);
}

/** The list offers the source under Location, `current` marked, and nothing on screen draws a switch. */
async function expectInFilters(mode, current = 'all') {
  await openLocation();
  const offered = (await sheetButtons()).filter((button) => button.pressed !== null);
  for (const [id, label] of Object.entries(SOURCES)) {
    const button = offered.find((item) => item.text.startsWith(label));
    assert.ok(button, `${mode}: Location does not offer ${label} (${JSON.stringify(offered)})`);
    assert.equal(button.pressed, String(id === current), `${mode}: ${label} is marked wrongly`);
  }
  await clickInSheet(SOURCES[current]);
  await applySheet();
  const at = await where();
  assert.equal(at.sidebar, 0, `${mode}: the sidebar draws a source switch`);
  assert.equal(at.legacy, 0, `${mode}: the sidebar still draws its source row`);
  assert.equal(at.total, 0, `${mode}: a source switch is on screen beside the list, saw ${at.total}`);
}

describe('Mail source: Filters and view in the list, a switch in chat', function () {
  this.timeout(180_000);
  let ready = false;
  const initial = { advanced: null, folders: null, accounts: null, chat: false };

  before(async function () {
    ready = (await waitForApp()) === 'ready';
    if (!ready) this.skip();
    await openSettings();
    // Appearance's Sidebar and Window tabs are Advanced's: the harness seed is Advanced, but a
    // profile left in Regular would hide them.
    initial.advanced = await browser.execute((sel) => document.querySelector(sel)?.checked === true, SWITCH);
    if (!initial.advanced) {
      await browser.execute((sel) => document.querySelector(sel)?.click(), SWITCH);
      await wait(() => browser.execute((sel) => document.querySelector(sel)?.checked === true, SWITCH),
        'Show advanced settings did not turn on');
    }
    assert.equal(await clickSettingsNav(L('settings.appearance.appearance')), true);
    assert.equal(await clickSettingsNav(L('settings.appearance.section.sidebar')), true);
    initial.folders = await pressedChoice(Object.values(FOLDER_LAYOUTS));
    initial.accounts = await pressedChoice(ACCOUNT_LAYOUTS);
    assert.equal(await clickSettingsNav(L('settings.appearance.section.window')), true);
    initial.chat = await segmentPressed('Chat');
    await closeSettings();
    if (initial.chat) await pickMailView('Email');
    await wait(() => browser.execute((sel) => !!document.querySelector(sel), HEADER), 'The message list header never appeared');
    // An account, not All Inboxes, so the Tabs row has its "..." panel.
    await wait(() => browser.execute(() => {
      const row = document.querySelector('[data-testid="sidebar-account-list"] .sidebar-account-open');
      row?.click();
      return !!row;
    }), 'The sidebar listed no account');
  });

  after(async function () {
    if (!ready) return;
    try {
      if (await browser.execute((sel) => !!document.querySelector(sel), CHAT)) await pickMailView('Email');
      if (await sourceChip()) await pickListSource('all');
      await openAppearance('settings.appearance.section.sidebar');
      if (initial.accounts && (await pressedChoice(ACCOUNT_LAYOUTS)) !== initial.accounts) await pickLayout(initial.accounts);
      const folders = initial.folders || FOLDER_LAYOUTS.shared;
      if ((await pressedChoice(Object.values(FOLDER_LAYOUTS))) !== folders) await pickLayout(folders);
      if (initial.chat) {
        assert.equal(await clickSettingsNav(L('settings.appearance.section.window')), true);
        await clickSegment('Chat');
      }
      if (initial.advanced === false) {
        await browser.execute((sel) => document.querySelector(sel)?.click(), SWITCH);
        await wait(() => browser.execute((sel) => document.querySelector(sel)?.checked === false, SWITCH),
          'Show advanced settings did not turn back off');
      }
    } finally {
      await closeSettings();
    }
  });

  it('is under Filters and view, Location, with the folders under the accounts (With accounts)', async function () {
    await pickSidebarFolders(FOLDER_LAYOUTS.shared);
    await expectInFilters('With accounts');
  });

  it('switches the source: Vault, then Server, then All mail', async function () {
    await pickListSource('local');
    await expectInFilters('Vault chosen', 'local');
    await pickListSource('server');
    await pickListSource('all');
  });

  it('is there in Tabs mode, and the Tabs "..." panel has none', async function () {
    await pickSidebarFolders(FOLDER_LAYOUTS.tabs);
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="folder-tabs"]')), 'Tabs mode drew no chip row');
    await expectInFilters('Tabs');

    await clickButton(L('sidebar.allFolders'), '[data-testid="folder-tabs"]');
    await wait(() => browser.execute(() => !!document.querySelector('.folder-tabs-panel [data-testid="folder-row"]')), 'The "..." panel did not list the folders');
    assert.equal(await browser.execute((group) => document.querySelectorAll(`.folder-tabs-panel ${group}`).length, GROUP), 0,
      'The Tabs "..." panel still draws a source switch');
    await clickButton(L('sidebar.closeFolderList'), '.folder-tabs-panel');
    await wait(() => browser.execute(() => !document.querySelector('.folder-tabs-panel [data-testid="folder-row"]')), 'The "..." panel did not close');
  });

  it('is there in the account tree, which has no source row any more', async function () {
    await pickSidebarFolders(FOLDER_LAYOUTS.tree);
    await expectInFilters('Account tree');
    await pickListSource('local');
    await pickListSource('all');
  });

  it('is a switch in the chat view\'s header, and switches the source there', async function () {
    await pickSidebarFolders(FOLDER_LAYOUTS.shared);
    await pickMailView('Chat');
    await wait(async () => (await where()).chat === 1, `Chat: no source switch in the chat view (${JSON.stringify(await where())})`);
    const at = await where();
    assert.equal(at.sidebar, 0, 'Chat: the sidebar draws a source switch');
    assert.equal(at.total, 1, `Chat: expected one source switch on screen, saw ${at.total}`);
    assert.deepEqual(await names(CHAT), SOURCES);
    await pickSource(CHAT, 'server');
    await pickSource(CHAT, 'all');
    await pickMailView('Email');
    await expectInFilters('Back in Email');
  });
});
