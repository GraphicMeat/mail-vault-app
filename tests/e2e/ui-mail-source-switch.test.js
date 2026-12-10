/**
 * E2E: the mail source switch (All mail / Server / Vault) lives in the message list's header in
 * every sidebar folder layout, and in the chat view's header. The sidebar, the account tree and
 * the Tabs "..." panel no longer draw it. (UI-only.)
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
const GROUP = `[role="group"][aria-label="${L('sidebar.mailSource')}"]`;
const HEADER = '[data-testid="email-list-header"]';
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
  .some((button) => button.offsetHeight > 0 && button.textContent.trim() === text && button.getAttribute('aria-pressed') === 'true'), label);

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
  await wait(() => browser.execute((sel, wanted) => [...document.querySelectorAll(`${sel} button[aria-pressed="true"]`)]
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

/** The switch is in the list header, once, and nowhere in the sidebar. */
async function expectInListHeader(mode) {
  await wait(async () => (await where()).header === 1, `${mode}: no source switch in the list header (${JSON.stringify(await where())})`);
  const at = await where();
  assert.equal(at.sidebar, 0, `${mode}: the sidebar still draws a source switch`);
  assert.equal(at.legacy, 0, `${mode}: the sidebar still draws its source row`);
  assert.equal(at.total, 1, `${mode}: expected one source switch on screen, saw ${at.total}`);
  assert.deepEqual(await names(HEADER), SOURCES, `${mode}: the switch's buttons are not All mail, Server, Vault`);
}

describe('Mail source switch in the list header', function () {
  this.timeout(180_000);
  let ready = false;
  const initial = { advanced: null, folders: null, accounts: null, chat: false };

  before(async function () {
    ready = (await waitForApp()) === 'ready';
    if (!ready) this.skip();
    await openSettings();
    // Appearance's Sidebar and Window tabs are Advanced's: the harness seed is Advanced, but a
    // profile left in Regular would hide them.
    initial.advanced = await browser.execute((sel) => document.querySelector(sel)?.getAttribute('aria-checked') === 'true', SWITCH);
    if (!initial.advanced) {
      await browser.execute((sel) => document.querySelector(sel)?.click(), SWITCH);
      await wait(() => browser.execute((sel) => document.querySelector(sel)?.getAttribute('aria-checked') === 'true', SWITCH),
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
  });

  after(async function () {
    if (!ready) return;
    try {
      if (await browser.execute((sel) => !!document.querySelector(sel), CHAT)) await pickMailView('Email');
      if ((await where()).header) await pickSource(HEADER, 'all');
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
        await wait(() => browser.execute((sel) => document.querySelector(sel)?.getAttribute('aria-checked') === 'false', SWITCH),
          'Show advanced settings did not turn back off');
      }
    } finally {
      await closeSettings();
    }
  });

  it('sits in the list header with the folders under the accounts (With accounts)', async function () {
    await pickSidebarFolders(FOLDER_LAYOUTS.shared);
    await expectInListHeader('With accounts');
  });

  it('switches the source: Vault, then Server, then All mail', async function () {
    await pickSource(HEADER, 'local');
    await pickSource(HEADER, 'server');
    await pickSource(HEADER, 'all');
  });

  it('sits in the list header in Tabs mode, and the Tabs "..." panel has none', async function () {
    await pickSidebarFolders(FOLDER_LAYOUTS.tabs);
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="folder-tabs"]')), 'Tabs mode drew no chip row');
    await expectInListHeader('Tabs');

    await clickButton(L('sidebar.allFolders'), '[data-testid="folder-tabs"]');
    await wait(() => browser.execute(() => !!document.querySelector('.folder-tabs-panel [data-testid="folder-row"]')), 'The "..." panel did not list the folders');
    assert.equal(await browser.execute((group) => document.querySelectorAll(`.folder-tabs-panel ${group}`).length, GROUP), 0,
      'The Tabs "..." panel still draws a source switch');
    await clickButton(L('sidebar.closeFolderList'), '.folder-tabs-panel');
    await wait(() => browser.execute(() => !document.querySelector('.folder-tabs-panel [data-testid="folder-row"]')), 'The "..." panel did not close');
    await expectInListHeader('Tabs, panel closed');
  });

  it('sits in the list header in the account tree, which has no source row any more', async function () {
    await pickSidebarFolders(FOLDER_LAYOUTS.tree);
    await expectInListHeader('Account tree');
    await pickSource(HEADER, 'local');
    await pickSource(HEADER, 'all');
  });

  it('sits in the chat view\'s header, and switches the source there', async function () {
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
    await expectInListHeader('Back in Email');
  });
});
