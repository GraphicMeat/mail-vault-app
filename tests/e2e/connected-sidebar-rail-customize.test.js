/**
 * E2E: the collapsed sidebar (rail) in every folder mode, and Customize Sidebar, over the seeded
 * mock-IMAP accounts (luke and vader; see wdio.conf.js).
 *
 * The rail: every unread count sits on its folder's icon and inside the rail, leaf and parent icons
 * share one column, Tabs mode draws no folders there (the chips above the list hold them), Pinned only
 * and Smart draw what their rule keeps, and All Inboxes shows its unread count. Customize: every eye
 * toggle, the shortcut and progress positions, the bottom bar, all through the real edit panel, and
 * all surviving a reload; the download progress stays where it is put and keeps its height when the
 * download finishes (no jump on an account switch).
 *
 * The folder mode and the download counts are set through the e2e seams as setup only; the thing
 * under test (what the sidebar draws, and every Customize choice) goes through the real controls.
 * The spec leaves the profile as it found it.
 */

import assert from 'node:assert/strict';
import { assertSidebarFooter } from './sidebarFooter.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './mockImap.js';
import { waitForApp, waitForEmails, reloadApp, switchToFolder } from './helpers.js';

const LUKE = 'luke@mock.test';
const DEFAULTS = {
  sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, foldedAccounts: {}, pinnedFolders: {},
  sidebarHidden: {}, sidebarShortcutsAt: 'top', sidebarFooter: true, sidebarProgressAt: 'bottom',
};

const wait = (predicate, message, timeout = 15_000) => browser.waitUntil(predicate, { timeout, interval: 150, timeoutMsg: message });
const accountId = email => browser.mockAccounts.find(account => account.email === email).id;
const settings = (read, ...args) => browser.execute(`return (${read.toString()})(window.__SETTINGS_STORE__.getState(), ...arguments)`, ...args);
const setSettings = patch => browser.execute(next => window.__SETTINGS_STORE__.setState(next), patch);
// The settings file the app reads back on reload; a reload before the write lands proves nothing.
function diskSettings() {
  try {
    return JSON.parse(readFileSync(join(appDataDir(browser.testDataDir), 'frontend-settings.json'), 'utf8'))['mailvault-settings']?.state;
  } catch { return null; }
}
const written = (check, message) => wait(() => { const state = diskSettings(); return !!state && check(state); }, message);
const hydrated = () => wait(() => browser.execute(() => !!window.__SETTINGS_STORE__?.persist?.hasHydrated?.()), 'Settings did not hydrate after reload');

/** The folder paths the rail draws right now. */
const railPaths = () => browser.execute(() => [...document.querySelectorAll('.sidebar-collapsed-rail [data-testid="folder-row"][data-path]')]
  .filter(row => row.offsetHeight > 0).map(row => row.dataset.path));

async function clickByLabel(label, root = '[data-testid="sidebar"]', role = 'button') {
  const selector = role === 'button' ? 'button, [role^="menuitem"], [role="radio"], label:has(input[type="radio"])' : `[role="${role}"]`;
  await wait(() => browser.execute((scope, wanted, sel) => [...document.querySelectorAll(`${scope} :is(${sel})`)].some(item =>
    [item.getAttribute('aria-label'), item.title, item.textContent.trim()].includes(wanted) && item.offsetHeight > 0 && !item.disabled),
  root, label, selector), `No enabled control "${label}" in ${root}`);
  await browser.execute((scope, wanted, sel) => {
    const item = [...document.querySelectorAll(`${scope} :is(${sel})`)].find(node =>
      [node.getAttribute('aria-label'), node.title, node.textContent.trim()].includes(wanted) && node.offsetHeight > 0 && !node.disabled);
    item.scrollIntoView({ block: 'center', behavior: 'instant' });
    item.click();
  }, root, label, selector);
}

const collapse = async () => {
  await clickByLabel('Collapse sidebar');
  await wait(() => browser.execute(() => !!document.querySelector('.sidebar-collapsed-rail')), 'The sidebar did not collapse');
};
const expand = async () => {
  await clickByLabel('Expand sidebar');
  await wait(() => browser.execute(() => !document.querySelector('.sidebar-collapsed-rail')), 'The sidebar did not expand');
};
const startCustomizing = async () => {
  await clickByLabel('More');
  await clickByLabel('Customize Sidebar…', '[data-testid="sidebar-more-menu"]');
  await wait(() => browser.execute(() => !!document.querySelector('[data-testid="sidebar-edit-panel"]')), 'Customize did not open');
};
const doneCustomizing = async () => {
  await clickByLabel('Done', '[data-testid="sidebar-edit-bar"]');
  await wait(() => browser.execute(() => !document.querySelector('[data-testid="sidebar-edit-panel"]')), 'Customize did not close');
};
/** Click every eye in the edit panel that currently reads `verb` ("Hide" or "Show"). */
const flipEyes = verb => browser.execute(prefix => {
  const eyes = [...document.querySelectorAll('[data-testid="sidebar-edit-panel"] .sidebar-edit-eye')]
    .filter(eye => (eye.getAttribute('aria-label') || '').startsWith(`${prefix} `));
  for (const eye of eyes) eye.click();
  return eyes.map(eye => eye.getAttribute('aria-label'));
}, verb);

describe('Collapsed sidebar and Customize Sidebar', function () {
  this.timeout(240_000);

  before(async function () {
    assert.equal(await waitForApp(), 'ready');
    await waitForEmails();
    assert.ok(browser.mockAccounts.length >= 2, 'Two mock accounts are required');
    await setSettings(DEFAULTS);
    await switchToFolder(LUKE, 'INBOX');
  });

  after(async function () {
    await setSettings(DEFAULTS);
  });

  it('rail: every unread count sits on its folder icon, inside the rail, and the icons share one column', async function () {
    await collapse();
    await wait(async () => (await railPaths()).includes('Sent'), 'The rail drew no folders');
    // Open the nested branch so a leaf and a parent are both on the rail.
    await browser.execute(() => document.querySelector('.sidebar-collapsed-rail [data-testid="folder-toggle"][data-path="Kunden"]')?.click());
    await wait(async () => (await railPaths()).includes('Kunden/Company XY'), 'Kunden did not open on the rail');

    // Folder counts arrive from the daemon after the list paints.
    await wait(() => browser.execute(() => !!document.querySelector('.sidebar-collapsed-rail .sidebar-collapsed-folders [data-testid="folder-unseen"]')),
      'No folder on the rail shows an unread count (the seed has unread mail outside INBOX)', 30_000);
    const geometry = await browser.execute(() => {
      const rail = document.querySelector('.sidebar-collapsed-rail').getBoundingClientRect();
      const icons = [...document.querySelectorAll('.sidebar-collapsed-rail [data-testid="folder-rail-icon"]')].filter(icon => icon.offsetHeight > 0);
      const badges = [...document.querySelectorAll('.sidebar-collapsed-rail .sidebar-collapsed-folders [data-testid="folder-unseen"]')].map(badge => {
        const icon = badge.closest('[data-testid="folder-rail-icon"]');
        const b = badge.getBoundingClientRect();
        const i = icon?.getBoundingClientRect();
        return { onIcon: !!icon, text: badge.textContent, gap: i ? Math.round(b.left - i.right) : null, top: i ? Math.round(i.top - b.top) : null, inside: b.right <= rail.right + 0.5 && b.left >= rail.left };
      });
      return { lefts: [...new Set(icons.map(icon => Math.round(icon.getBoundingClientRect().left)))], badges };
    });
    assert.ok(geometry.badges.length > 0, 'No folder on the rail shows an unread count (the seed has unread mail outside INBOX)');
    for (const badge of geometry.badges) {
      assert.equal(badge.onIcon, true, `A count is not on its icon: ${JSON.stringify(badge)}`);
      assert.equal(badge.inside, true, `A count hangs out of the rail: ${JSON.stringify(badge)}`);
      assert.ok(badge.gap <= 0 && badge.gap >= -14, `A count is not on its icon's corner: ${JSON.stringify(badge)}`);
    }
    assert.equal(geometry.lefts.length, 1, `Rail folder icons are not in one column: ${JSON.stringify(geometry.lefts)}`);
  });

  it('rail: Tabs draws no folders, Pinned only and Smart filter, every other mode draws them all', async function () {
    // Open Archive while the wide list still lists it: Pinned only keeps the open folder on the rail.
    await expand();
    await switchToFolder(LUKE, 'Archive');
    await collapse();
    await setSettings({ sidebarFolders: 'tabs' });
    await wait(() => browser.execute(() => !document.querySelector('.sidebar-collapsed-rail .sidebar-collapsed-folders')), 'Tabs mode still lists folders on the rail');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="folder-tabs"]')), 'Tabs mode lost its chip row with the sidebar collapsed');

    await setSettings({ sidebarFolders: 'pinned', pinnedFolders: { [accountId(LUKE)]: ['Sent'] } });
    await wait(async () => {
      const paths = await railPaths();
      return paths.includes('INBOX') && paths.includes('Sent') && paths.includes('Archive') && !paths.includes('Kunden');
    }, `Pinned only drew the wrong folders on the rail (Inbox, the pin and the open folder only): ${JSON.stringify(await railPaths())}`);

    await setSettings({ sidebarFolders: 'smart', pinnedFolders: {} });
    await wait(async () => (await railPaths()).includes('INBOX'), 'Smart dropped Inbox from the rail');

    for (const mode of ['shared', 'separate', 'nested', 'tree']) {
      await setSettings({ sidebarFolders: mode, foldedAccounts: {} });
      await wait(async () => {
        const paths = await railPaths();
        return ['INBOX', 'Sent', 'Archive', 'Kunden'].every(path => paths.includes(path));
      }, `${mode}: the rail did not draw every folder, saw ${JSON.stringify(await railPaths())}`);
    }
    // Back to shared before opening Inbox: a folded account in the tree lists no folder to find it by.
    await setSettings({ sidebarFolders: 'shared' });
    await expand();
    await switchToFolder(LUKE, 'INBOX');
  });

  it('rail: All Inboxes shows its unread count, draws nothing in Tabs, and the fold survives a reload', async function () {
    await setSettings({ sidebarFolders: 'shared' });
    await collapse();
    await clickByLabel('All Inboxes');
    await wait(() => browser.execute(() => !!document.querySelector('.sidebar-collapsed-folders [aria-current="true"] [data-testid="folder-unseen"]')),
      'The rail Inbox of All Inboxes shows no unread count');
    const inside = await browser.execute(() => {
      const rail = document.querySelector('.sidebar-collapsed-rail').getBoundingClientRect();
      const badge = document.querySelector('.sidebar-collapsed-folders [aria-current="true"] [data-testid="folder-unseen"]').getBoundingClientRect();
      return badge.right <= rail.right + 0.5;
    });
    assert.equal(inside, true, 'The All Inboxes count hangs out of the rail');

    await setSettings({ sidebarFolders: 'tabs' });
    await wait(() => browser.execute(() => !document.querySelector('.sidebar-collapsed-rail .sidebar-collapsed-folders')), 'Tabs still lists All Inboxes folders on the rail');
    await setSettings({ sidebarFolders: 'shared' });

    assert.equal(await settings(state => state.sidebarCollapsed), true);
    await written(state => state.sidebarCollapsed === true, 'The collapse was not written to disk');
    assert.equal(await reloadApp(), 'ready');
    await hydrated();
    await wait(() => browser.execute(() => !!document.querySelector('.sidebar-collapsed-rail')), 'The collapsed sidebar came back expanded after a reload');
    await expand();
    await switchToFolder(LUKE, 'INBOX');
  });

  it('keeps the version opt-in across reloads and fills the footer with or without Focus', async function () {
    await setSettings(DEFAULTS);
    await wait(() => browser.execute(() => !!document.querySelector('.sidebar-footer-actions')), 'Footer did not mount');
    const versionShown = () => browser.execute(() => !!document.querySelector('.sidebar-version'));
    const toggleVersion = async () => {
      await startCustomizing();
      const label = await browser.execute(() =>
        document.querySelector('.sidebar-edit-eye[aria-label*="MailVault v"]')?.getAttribute('aria-label'));
      assert.ok(label, 'Missing version visibility control');
      await clickByLabel(label, '[data-testid="sidebar-edit-panel"]');
      await doneCustomizing();
    };
    assert.equal(await versionShown(), false);
    await assertSidebarFooter(browser, 34);
    await setSettings({ sidebarFooter: false });
    await wait(() => browser.execute(() => !!document.querySelector('.sidebar-footer-links')), 'No links-only bar');
    await assertSidebarFooter(browser, 34);
    await toggleVersion();
    await wait(versionShown, 'Version did not appear with the links');
    await written(s => s.sidebarHidden?.version === false && !s.sidebarFooter, 'Version choice was not persisted');
    assert.equal(await reloadApp(), 'ready');
    await hydrated();
    await wait(versionShown, 'Version disappeared after reload');
    await toggleVersion();
    await wait(async () => !(await versionShown()), 'Version label stayed visible');
    await setSettings({ sidebarFooter: true });
  });

  it('Customize: every item hides and shows, the positions move, and it all survives a reload', async function () {
    await startCustomizing();
    const hidden = await flipEyes('Hide');
    assert.ok(hidden.length >= 9, `Expected an eye per shortcut, All Inboxes, the bottom bar, links and progress, saw ${JSON.stringify(hidden)}`);
    await wait(async () => {
      const state = await settings(s => ({ hidden: s.sidebarHidden, footer: s.sidebarFooter }));
      return state.footer === false && ['scheduled', 'insights', 'views', 'notes', 'contacts', 'allInboxes', 'links', 'progress', 'version'].every(key => state.hidden[key] === true);
    }, 'Not every eye reached the settings store');
    // Nowhere to place a hidden progress: its position choice goes away.
    assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="sidebar-edit-panel"] [role="radiogroup"][aria-label="Progress position"]')), false,
      'A hidden progress still offers a position');
    await clickByLabel('Below accounts', '[data-testid="sidebar-edit-panel"]');
    await wait(async () => (await settings(s => s.sidebarShortcutsAt)) === 'bottom', 'Below accounts did not reach the store');
    await doneCustomizing();

    const gone = () => browser.execute(() => ({
      scheduled: !!document.querySelector('[data-testid="sidebar-scheduled-btn"]'),
      insights: !!document.querySelector('[data-testid="open-insights"]'),
      notes: !!document.querySelector('[data-testid="open-notes"]'),
      contacts: !!document.querySelector('[data-testid="open-contacts"]'),
      allInboxes: [...document.querySelectorAll('[data-testid="sidebar"] button')].some(b => (b.textContent || '').trim().startsWith('All Inboxes')),
      footer: !!document.querySelector('.sidebar-footer'),
      version: !!document.querySelector('.sidebar-version'),
    }));
    await wait(async () => Object.values(await gone()).every(shown => !shown), `Hidden items still drawn: ${JSON.stringify(await gone())}`);

    await written(state => state.sidebarFooter === false && state.sidebarShortcutsAt === 'bottom' && state.sidebarHidden?.progress === true,
      'The Customize choices were not written to disk');
    assert.equal(await reloadApp(), 'ready');
    await hydrated();
    await wait(async () => Object.values(await gone()).every(shown => !shown), `Hidden items came back after a reload: ${JSON.stringify(await gone())}`);
    assert.equal(await settings(s => s.sidebarShortcutsAt), 'bottom', 'The shortcut position did not survive a reload');

    await startCustomizing();
    await flipEyes('Show');
    await clickByLabel('Above accounts', '[data-testid="sidebar-edit-panel"]');
    await wait(async () => {
      const state = await settings(s => ({ hidden: s.sidebarHidden, footer: s.sidebarFooter, at: s.sidebarShortcutsAt }));
      return state.footer === true && state.at === 'top' && Object.values(state.hidden).every(value => !value);
    }, 'Show did not bring every item back');
    await doneCustomizing();
    await wait(async () => Object.values(await gone()).every(shown => shown), `Shown items are still missing: ${JSON.stringify(await gone())}`);
  });

  it('download progress: stays on the chosen side while customizing and without a bottom bar, and keeps its height when done', async function () {
    const fill = (cached, total) => browser.execute((c, n) => window.__MAIL_STORE__.setState({ cachedCount: c, totalEmails: n }), cached, total);
    const where = () => browser.execute(() => ({
      top: !!document.querySelector('[data-testid="sidebar-status-chips"] [role="progressbar"]'),
      bar: !!document.querySelector('.sidebar-footer [role="progressbar"]'),
      strip: !!document.querySelector('[data-testid="sidebar-progress-bottom"] [role="progressbar"]'),
    }));
    const heightOf = selector => browser.execute(sel => document.querySelector(sel)?.getBoundingClientRect().height ?? -1, selector);

    await setSettings(DEFAULTS);
    await fill(40, 100);
    await wait(async () => (await where()).bar, `Bottom (default) did not draw the progress in the bottom bar: ${JSON.stringify(await where())}`);

    await startCustomizing();
    await fill(40, 100);
    await wait(async () => {
      const at = await where();
      return at.strip && !at.top;
    }, `While customizing, Bottom moved the progress: ${JSON.stringify(await where())}`);
    await clickByLabel('Top', '[data-testid="sidebar-edit-panel"]');
    await wait(async () => {
      const at = await where();
      return at.top && !at.strip;
    }, `Top did not move the progress up while customizing: ${JSON.stringify(await where())}`);

    // Top: done downloading keeps the row's height.
    const topBefore = await heightOf('[data-testid="sidebar-status-chips"]');
    await fill(100, 100);
    await wait(async () => !(await where()).top, 'The progress bar stayed after the download finished');
    assert.equal(await heightOf('[data-testid="sidebar-status-chips"]'), topBefore, 'The top progress row changed height when the download finished');

    await clickByLabel('Bottom', '[data-testid="sidebar-edit-panel"]');
    // Turn the bottom bar off: Bottom has no bar to sit in now.
    await browser.execute(() => {
      const eye = [...document.querySelectorAll('[data-testid="sidebar-edit-panel"] .sidebar-edit-eye')]
        .find(item => item.getAttribute('aria-label') === 'Hide Focus session & toolbar');
      eye?.click();
    });
    await wait(async () => (await settings(s => s.sidebarFooter)) === false, 'The bottom bar did not turn off');
    await doneCustomizing();
    await fill(40, 100);
    await wait(async () => {
      const at = await where();
      return at.strip && !at.top && !at.bar;
    }, `Bottom without a bottom bar did not keep the progress at the bottom: ${JSON.stringify(await where())}`);
    const stripBefore = await heightOf('[data-testid="sidebar-progress-bottom"]');
    await fill(0, 0); // an account switch lands on an account with no count yet
    await wait(async () => !(await where()).strip, 'The progress bar stayed with nothing to download');
    assert.equal(await heightOf('[data-testid="sidebar-progress-bottom"]'), stripBefore, 'The bottom progress changed height on an account switch');

    await startCustomizing();
    await flipEyes('Show');
    await wait(async () => (await settings(s => s.sidebarFooter)) === true, 'The bottom bar did not come back');
    await doneCustomizing();
  });

  it('a switcher with nested or tree folders draws them in their own section', async function () {
    for (const folders of ['nested', 'tree']) {
      await setSettings({ sidebarAccounts: 'switcher', sidebarFolders: folders });
      await wait(() => browser.execute(() => {
        const section = document.querySelector('[data-sidebar-accounts="switcher"][data-sidebar-folders="separate"] section.sidebar-folder-section');
        section?.querySelector('[data-testid="fold-toggle"][aria-expanded="false"]')?.click();
        return !!section?.querySelector('[data-testid="folder-row"]');
      }),
        `switcher + ${folders} did not draw a folder section`);
      assert.equal(await browser.execute(() => !!document.querySelector('[data-testid="account-tree-folders"]')), false, `switcher + ${folders} drew an account tree`);
    }
    await setSettings({ sidebarAccounts: 'list', sidebarFolders: 'shared' });
  });
});
