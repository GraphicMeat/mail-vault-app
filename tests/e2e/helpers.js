/**
 * Shared E2E test helpers for MailVault WebdriverIO tests.
 *
 * Provides wait utilities, keyboard helpers, and navigation helpers.
 * Accounts are seeded mock-IMAP accounts in an isolated HOME (see wdio.conf.js),
 * so nothing here has to protect real accounts from the suite.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const EXE = process.platform === 'win32' ? '.exe' : '';

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

/**
 * WebdriverIO's `expect` takes ONE argument (jest's `expect(actual, message)`
 * throws "Expect takes at most one argument"). Run `assertion` and, if it
 * fails, prefix the failure with `message`:
 *   expecting(`vault files for uid ${uid}`, () => expect(names).toHaveLength(1));
 */
export function expecting(message, assertion) {
  try {
    assertion();
  } catch (err) {
    if (err && typeof err.message === 'string') err.message = `${message}: ${err.message}`;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Wait helpers
// ---------------------------------------------------------------------------

// Diagnostics for headless CI: what is the webview actually showing?
async function dumpAppState(label) {
  try {
    const dom = await browser.execute(() => ({
      readyState: document.readyState,
      href: location.href,
      title: document.title,
      rootPresent: document.querySelector('#root') !== null,
      sidebar: (() => {
        const s = document.querySelector('[data-testid="sidebar"]');
        return s ? { offsetHeight: s.offsetHeight, rect: s.getBoundingClientRect() } : null;
      })(),
      bodyText: (document.body?.textContent || '').slice(0, 500),
      bodyLength: document.body?.innerHTML?.length ?? -1,
      bodyHead: (document.body?.innerHTML || '').slice(0, 1500),
    }));
    console.log(`[waitForApp] DOM at ${label}:`, JSON.stringify(dom));
  } catch (e) {
    console.log(`[waitForApp] DOM dump failed (${label}):`, e.message);
  }
  try {
    if (browser.testDataDir) {
      await browser.saveScreenshot(`${browser.testDataDir}/waitforapp-${label}-${Date.now()}.png`);
    }
  } catch (e) {
    console.log(`[waitForApp] screenshot failed (${label}):`, e.message);
  }
}

/**
 * Wait for the app to fully load.
 *
 * `onboardingComplete` is seeded true before every spec (wdio.conf.js
 * `beforeSession`, the same way wdio.screenshots.conf.js already seeds it),
 * so the app boots straight past the onboarding tour. Only
 * connected-onboarding.test.js ever sees that flow, and it clears the flag
 * and drives the tour itself — this helper only has two states to find:
 *
 * 1. Welcome (no accounts) — returns 'welcome' so tests can branch
 * 2. Main UI (sidebar visible) — returns 'ready'
 *
 * Keyed on `data-testid`, not copy: a button's label is free to change (or
 * disappear — see connected-onboarding.test.js's header comment) without
 * this hanging instead of failing.
 *
 * @returns {'ready' | 'welcome'}
 */
export async function waitForApp(timeout = 30_000) {
  try {
    return await browser.waitUntil(
      async () => {
        return browser.execute(() => {
          const sidebar = document.querySelector('[data-testid="sidebar"]');
          if (sidebar && sidebar.offsetHeight > 0) return 'ready';
          if (document.querySelector('[data-testid="welcome-screen"]')) return 'welcome';
          return null; // still loading (keychain prompt, etc.)
        });
      },
      {
        timeout,
        timeoutMsg: `App did not reach a ready state within ${timeout}ms (neither sidebar nor welcome screen appeared)`,
        interval: 500,
      },
    );
  } catch (err) {
    await dumpAppState('not-ready');
    throw err;
  }
}

/**
 * Reload the webview and wait for the NEW page to be ready.
 *
 * tauri-wd answers `refresh()` / `location.reload()` before the old document
 * unloads, so a bare `waitForApp()` straight after reads 'ready' off the page
 * that is about to die, and the next store read races the fresh boot. Mark
 * the old document, wait for the mark to be gone, then wait for the app.
 */
export async function reloadApp(timeout = 30_000) {
  await browser.execute(() => { window.__e2eBeforeReload = true; window.location.reload(); });
  await browser.waitUntil(
    async () => {
      try {
        return await browser.execute(() => window.__e2eBeforeReload !== true);
      } catch {
        return false; // mid-navigation
      }
    },
    { timeout, interval: 100, timeoutMsg: `Page did not reload within ${timeout}ms` },
  );
  return waitForApp(timeout);
}

/**
 * Wait for at least one email row to appear in the email list.
 * Times out after 60 seconds (emails may need IMAP fetch).
 */
export async function waitForEmails(timeout = 60_000) {
  await browser.waitUntil(
    async () => {
      const found = await browser.execute(() => {
        // Email rows are rendered inside a virtualized list or a plain list
        // Look for elements that represent email rows
        const rows = document.querySelectorAll(
          '[data-testid="email-row"], [class*="email-row"], [class*="EmailRow"]',
        );
        if (rows.length > 0) return true;
        // Fallback: look for elements inside the email list area with subject-like content
        const listArea = document.querySelector('[class*="email-list"], [class*="EmailList"]');
        if (listArea && listArea.children.length > 0) return true;
        // Fallback: virtualized rows from react-window
        const virtualRows = document.querySelectorAll('[style*="position: absolute"][style*="top:"]');
        if (virtualRows.length > 2) return true; // at least a couple of real rows
        return document.querySelector('[data-testid="email-list-empty-state"]') !== null;
      });
      return found;
    },
    {
      timeout,
      timeoutMsg: `No email rows appeared within ${timeout}ms`,
      interval: 1000,
    },
  );
}

// ---------------------------------------------------------------------------
// Keyboard helpers
// ---------------------------------------------------------------------------

/**
 * Press a single key.
 * @param {string} key - Key name (e.g. 'c', 'Escape', 'Enter')
 */
export async function pressKey(key) {
  await browser.keys(key);
}

/**
 * Press multiple keys sequentially with a 100ms delay between each.
 * @param {...string} keys - Key names
 */
export async function pressKeys(...keys) {
  for (const key of keys) {
    await browser.keys(key);
    await browser.pause(100);
  }
}

/**
 * Press a two-key sequence with a 200ms gap (e.g. Vim-style 'g' then 'i').
 * @param {string} key1 - First key
 * @param {string} key2 - Second key
 */
export async function pressSequence(key1, key2) {
  await browser.keys(key1);
  await browser.pause(200);
  await browser.keys(key2);
}

// ---------------------------------------------------------------------------
// Navigation helpers
// ---------------------------------------------------------------------------

/**
 * Navigate through the current Settings hierarchy using real controls.
 * Legacy callers of General mean Mail preferences; its three sections can be
 * requested directly. Appearance is an independent top-level destination.
 * Pages folded under a host nav entry (and Language, a tab of Mail
 * preferences) open their host first, then their tab.
 *
 * A nav item is matched on its page name only: in Advanced, a page only
 * Advanced has carries an "Advanced" tag (`.settings-adv-tag`) inside the
 * same button, so its textContent reads "ViewsAdvanced". The name is the
 * `.settings-nav-label` span, or the button's text without the tag.
 */
export async function clickSettingsNav(label) {
  const destination = label === 'General' ? 'Mail preferences' : label;
  const navigate = async wanted => {
    const kind = await browser.execute(name => {
      const root = document.querySelector('[data-testid="settings-page"][role="dialog"]');
      if (!root || root.closest('[hidden], [inert], [aria-hidden="true"]')) return null;
      const visible = element => element && element.offsetHeight > 0
        && getComputedStyle(element).visibility !== 'hidden';
      const nameOf = element => {
        const own = element.querySelector('.settings-nav-label');
        if (own) return own.textContent.trim();
        const copy = element.cloneNode(true);
        copy.querySelectorAll('.settings-adv-tag').forEach(tag => tag.remove());
        return copy.textContent.trim();
      };
      const button = [...root.querySelectorAll('.settings-nav-item, [role="tab"]')]
        .find(element => visible(element) && nameOf(element) === name);
      if (button) {
        button.click();
        // At phone width Settings is a list that opens one page at a time, named in the header.
        if (document.querySelector('.settings-window.settings-phone')) return 'phone';
        return button.getAttribute('role') === 'tab' ? 'tab' : 'page';
      }
      // The same destinations move into a native select in narrow windows.
      const select = root.querySelector('.settings-mobile-navigation select');
      const option = visible(select) && [...select.options].find(item => item.textContent.trim() === name);
      if (!option) return null;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, option.value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return 'mobile';
    }, wanted);
    if (!kind) return false;
    await browser.waitUntil(() => browser.execute((name, type) => {
      const root = document.querySelector('[data-testid="settings-page"][role="dialog"]');
      if (!root) return false;
      if (type === 'phone') return document.querySelector('.settings-phone .settings-header-title h3')?.textContent.trim() === name;
      if (type === 'mobile') return root.querySelector('.settings-mobile-navigation select')?.selectedOptions[0]?.textContent.trim() === name;
      const selector = type === 'tab' ? '[role="tab"][aria-selected="true"]' : '.settings-nav-item[aria-current="page"]';
      const nameOf = element => {
        const own = element.querySelector('.settings-nav-label');
        if (own) return own.textContent.trim();
        const copy = element.cloneNode(true);
        copy.querySelectorAll('.settings-adv-tag').forEach(tag => tag.remove());
        return copy.textContent.trim();
      };
      return [...root.querySelectorAll(selector)].some(element => nameOf(element) === name);
    }, wanted, kind), { timeout: 5000, interval: 100, timeoutMsg: `Settings did not navigate to ${wanted}` });
    return true;
  };
  const host = {
    Behavior: 'Mail preferences', Notifications: 'Mail preferences', 'Keyboard Shortcuts': 'Mail preferences',
    Security: 'Privacy & security', 'Tracker Blocking': 'Privacy & security', Encryption: 'Privacy & security',
    'Data Usage': 'Storage', 'Background Daemon': 'Diagnostics', Logs: 'Diagnostics', Language: 'Mail preferences',
  }[destination];
  if (host && !(await navigate(host))) return false;
  return navigate(destination);
}

/**
 * The folder drawer that takes the sidebar's place in a window under 600 px. `false` closes it.
 */
export async function setFolderDrawer(open = true) {
  const shown = () => browser.execute(() => (document.querySelector('.compact-drawer')?.getBoundingClientRect().width || 0) > 0);
  if (await shown() !== open) {
    await browser.execute((wanted) => {
      if (wanted) document.querySelector('.compact-actions [aria-haspopup="dialog"]')?.click();
      else document.querySelector('.compact-drawer-body')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    }, open);
  }
  await browser.waitUntil(async () => (await shown()) === open,
    { timeout: 10_000, interval: 100, timeoutMsg: `The folder drawer did not ${open ? 'open' : 'close'}` });
}

/**
 * Open or restore Settings via Meta+, then the sidebar gear if needed.
 * A retained minimized panel still has size, so only a visible, non-inert
 * `settings-page` with the active dialog role counts as open.
 */
/**
 * The executable path of `pid`, after proving it is a mailvault-daemon.
 *
 * Never kill by name/pattern: the NEGATIVE cases confirm the exact pid from
 * daemon.pid is a live daemon before signalling it, and throw rather than
 * touch anything else.
 */
export function daemonExecutable(pid) {
  let exe, command;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', ['-NoProfile', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; if ($p) { $p.ExecutablePath; $p.CommandLine }`],
      { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
      [exe, command] = out;
      if (!command) throw new Error('gone');
    } else {
      // The FIRST token is the executable path: `ensure_daemon_socket`
      // (src-tauri/src/main.rs) spawns it with `Command::new(&daemon_bin)`
      // and no arguments.
      command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
      exe = command.split(/\s+/)[0];
    }
  } catch {
    throw new Error(`daemon.pid names ${pid} but no such process exists; refusing to kill by name`);
  }
  if (!command.includes('mailvault-daemon')) {
    throw new Error(`daemon.pid names ${pid} but its command line ("${command}") is not mailvault-daemon; refusing to touch it`);
  }
  return exe;
}

/**
 * Hide every binary the daemon could be respawned from, not only the one that
 * is running.
 *
 * The three "NEGATIVE: with no daemon connection" cases rename the running
 * daemon aside so the on-demand respawn inside `daemon_rpc` fails and the RPC
 * answers `errors.daemonUnavailable`. That only works while the running binary
 * is the ONLY candidate: `find_daemon_binary` (src-tauri/src/main.rs) falls
 * back to `<cwd>/target/{debug,release}/mailvault-daemon` as well. A
 * `target/release/mailvault-daemon` left behind by any earlier build answers
 * the respawn, the RPC succeeds, and the test reads as a product regression
 * (2026-09-20: a three-hour-old release binary on the runner failed all three
 * this way).
 *
 * Returns the restore function; call it from a `finally`.
 */
export function hideDaemonBinaries(runningBinPath) {
  const candidates = new Set([runningBinPath]);
  for (const profile of ['debug', 'release']) {
    candidates.add(join(process.cwd(), 'target', profile, `mailvault-daemon${EXE}`));
  }
  const moved = [];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const hidden = `${path}.e2e-hidden`;
    renameSync(path, hidden);
    moved.push([hidden, path]);
  }
  if (moved.length === 0) {
    throw new Error(`no daemon binary to hide; looked at ${[...candidates].join(', ')}`);
  }
  return () => {
    for (const [hidden, path] of moved) {
      if (existsSync(hidden)) renameSync(hidden, path);
    }
  };
}

export async function openSettings() {
  const isOpen = () => browser.execute(() => {
    const el = document.querySelector('[data-testid="settings-page"]');
    return el?.getAttribute('role') === 'dialog' && el.offsetHeight > 0
      && !el.closest('[hidden], [inert], [aria-hidden="true"]')
      && getComputedStyle(el).visibility !== 'hidden';
  });

  await browser.keys(['Meta', ',']);
  await browser.pause(300);

  if (!(await isOpen())) {
    const settingsBtn = await browser.execute(() => {
      // Prefer the testid: the fallback below matches the English word
      // "settings" in a label, which is absent the moment the app runs in any
      // other language — and a helper that silently fails to open Settings
      // takes every downstream step with it.
      for (const btn of document.querySelectorAll('[data-testid="open-settings"]')) {
        if (btn.offsetHeight > 0) { btn.click(); return true; }
      }
      // The sidebar renders both collapsed and expanded button sets — only the
      // visible one may be clicked.
      for (const btn of document.querySelectorAll('button, a')) {
        if (btn.offsetHeight === 0) continue;
        const label = [
          btn.textContent || '',
          btn.getAttribute('aria-label') || '',
          btn.getAttribute('title') || '',
        ].join(' ').toLowerCase();
        if (label.includes('settings')) {
          btn.click();
          return true;
        }
      }
      return false;
    });

    if (!settingsBtn) {
      throw new Error('Could not open Settings: neither keyboard shortcut nor click worked');
    }
  }

  await browser.waitUntil(isOpen, {
    timeout: 10_000,
    interval: 250,
    timeoutMsg: 'Settings page did not open',
  });
}

/**
 * Close the Settings page by pressing Escape.
 * Includes a dispatch fallback for WKWebView reliability.
 */
export async function closeSettings() {
  const isOpen = () => browser.execute(() => {
    const el = document.querySelector('[data-testid="settings-page"]');
    return el?.getAttribute('role') === 'dialog' && el.offsetHeight > 0
      && !el.closest('[hidden], [inert], [aria-hidden="true"]')
      && getComputedStyle(el).visibility !== 'hidden';
  });

  // A minimized Settings session belongs to its bubble; Escape here would
  // otherwise act on mail or another working surface underneath it.
  if (!(await isOpen())) return;
  await pressKey('Escape');
  await browser.pause(300);

  if (await isOpen()) {
    await browser.execute(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true,
      }));
    });
    await browser.pause(300);
  }
}

/**
 * Open the email-list search bar.
 *
 * The bar is collapsed behind the toolbar's magnifier — nothing in the list view
 * shows a search input until it is clicked.
 */
export async function openSearch() {
  const inputVisible = () => browser.execute(() => {
    const input = document.querySelector('input[placeholder*="Search"], input[placeholder*="search"]');
    return input !== null && input.offsetHeight > 0;
  });

  if (await inputVisible()) return;

  const clicked = await browser.execute(() => {
    const btn = document.querySelector('button[title="Search emails"]');
    if (!btn || btn.offsetHeight === 0) return false;
    btn.click();
    return true;
  });

  if (!clicked) throw new Error('Could not find the search toggle in the list toolbar');

  await browser.waitUntil(inputVisible, {
    timeout: 5000,
    interval: 200,
    timeoutMsg: 'Search input did not appear after opening search',
  });
}

/**
 * Open the Compose modal by pressing 'c'.
 */
export async function openCompose() {
  await pressKey('c');
  await browser.pause(300);
}

// ---------------------------------------------------------------------------
// Sidebar / account switching
// ---------------------------------------------------------------------------

/**
 * Click a leaf element in the sidebar whose trimmed text is exactly `text` —
 * an account row or a folder row.
 *
 * Scoped to the sidebar on purpose: the list toolbar and the bulk modal both
 * carry their own "All" control, and an unscoped text search hits one of those
 * first and clicks it silently.
 */
export function clickSidebarItem(text) {
  return browser.execute((needle, FOLDED_BLOCK) => {
    const sidebar = document.querySelector('[data-testid="sidebar"]');
    if (!sidebar) return false;
    // Selecting an account, All Inboxes or a group folds its folder block (as an account tree row
    // starts folded): open it, so a folder row is there to click.
    sidebar.querySelector(FOLDED_BLOCK)?.click();
    for (const el of sidebar.querySelectorAll('*')) {
      if (el.children.length === 0 && (el.textContent || '').trim() === needle) {
        el.click();
        return true;
      }
    }
    return false;
  }, text, FOLDED_BLOCK);
}

/** The chevron of a folded sidebar folder block (list modes; the tree and Tabs have none). */
const FOLDED_BLOCK = '[data-testid="folder-selector"] .sidebar-find-row > [data-testid="fold-toggle"][aria-expanded="false"]';

/** The system's dark look for this window, as a dark Mac gives it, or its own again. */
export const systemDark = (dark) => browser.executeAsync((on, done) => {
  window.__TAURI__.core.invoke('e2e_system_dark', { dark: on }).then(() => done(null), e => done(String(e)));
}, dark);

/** Open the folder block if it is folded: every launch, account switch and All Inboxes folds it. */
export const unfoldFolders = () => browser.execute((folded) => {
  document.querySelector(`[data-testid="sidebar"] ${folded}`)?.click();
}, FOLDED_BLOCK);

/** True when the sidebar's text contains `name` — a folder row or an account row. A folded folder block is opened first. */
export const sidebarHasFolder = (name) => browser.execute((needle, folded) => {
  const sidebar = document.querySelector('[data-testid="sidebar"]');
  sidebar?.querySelector(folded)?.click();
  return (sidebar?.innerText || '').includes(needle);
}, name, FOLDED_BLOCK);

/** The list header — the only thing that names the folder actually on screen. */
export const folderHeaderText = () => browser.execute(() =>
  document.querySelector('[data-testid="mailbox-title"]')?.textContent?.trim() || '');

/**
 * Text of each row currently rendered. A virtualized list renders a window, so
 * this is "what is on screen", not "what the mailbox holds".
 *
 * The whole innerText, not its first line: a row starts with an empty line and
 * puts the subject third (`"\nSender 3\nLuke archive 3\nJan 4\n"`), so anything
 * that reads line 0 gets `""` for every row and silently compares blanks.
 */
export const visibleRowSubjects = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid="email-row"]')]
    .map((row) => (row.innerText || '').replace(/\s*\n\s*/g, ' | ').trim()));

/**
 * Switch to `email`'s `folderName` and wait until the view is really there.
 *
 * Every wait here is load-bearing:
 *   - the first folder fetch of a session races credential loading, so the
 *     account click is retried once before giving up on the folder listing;
 *   - `waitForEmails()` only asks "is some row rendered", which a virtualized
 *     list satisfies with the PREVIOUS folder's rows for a beat after the
 *     click — the header check is what makes the switch observable;
 *   - `waitForEmails()` also succeeds on the empty-state element, so a folder
 *     the caller knows is non-empty is re-clicked once if it lands empty.
 *
 * The whole sequence is retried once: a cold switch can time out with nothing
 * rendered at all, and a bare failure there says nothing about why.
 */
export async function switchToFolder(email, folderName, opts = {}) {
  try {
    await switchToFolderOnce(email, folderName, opts);
  } catch (e) {
    console.warn(`[switchToFolder] ${email} → ${folderName} failed once (${e.message}) — retrying`);
    await switchToFolderOnce(email, folderName, opts);
  }
}

/**
 * The store's own idea of where it is, when the E2E build exposes it.
 *
 * The list header is not enough to prove an account switch landed: every
 * account has a folder called INBOX, so `h2 === 'INBOX'` is equally true of the
 * account we just left. A switch that silently didn't happen then reads as a
 * mailbox with the wrong contents — which is exactly how a spec ends up
 * asserting against another account's mail and reporting it as missing.
 */
const activePair = () => browser.execute(() => {
  const s = window.__MAIL_STORE__?.getState?.();
  return s ? { accountId: s.activeAccountId, mailbox: s.activeMailbox } : null;
});

async function switchToFolderOnce(email, folderName, { requireRows = true } = {}) {
  const wantAccountId = (browser.mockAccounts || []).find((a) => a.email === email)?.id || null;

  // The account rows are populated after the first list paint, so a spec whose
  // `before` hook only waited for rows can start clicking before the sidebar
  // knows about every account. Wait for the entry instead of failing on a
  // missing one — this shows up only in a full-suite run, where the app is
  // warm and the spec reaches this line seconds earlier than it does alone.
  await browser.waitUntil(() => sidebarHasFolder(email), {
    timeout: 30_000, interval: 300,
    timeoutMsg: `Sidebar never listed account "${email}" (accounts seeded: ${
      (browser.mockAccounts || []).map((a) => a.email).join(', ')})`,
  });

  if (!(await clickSidebarItem(email))) throw new Error(`No sidebar entry for account "${email}"`);
  try {
    await browser.waitUntil(() => sidebarHasFolder(folderName), { timeout: 8_000, interval: 300 });
  } catch {
    if (!(await clickSidebarItem(email))) throw new Error(`No sidebar entry for account "${email}" on retry`);
    await browser.waitUntil(() => sidebarHasFolder(folderName), {
      timeout: 15_000, interval: 300, timeoutMsg: `${email} never listed a "${folderName}" folder`,
    });
  }

  if (wantAccountId) {
    await browser.waitUntil(async () => (await activePair())?.accountId === wantAccountId, {
      timeout: 15_000, interval: 300,
      timeoutMsg: `Clicking "${email}" never made it the active account (store says ${
        JSON.stringify(await activePair())}) — the click landed somewhere else, or the switch never completed`,
    });
  }

  if (!(await clickSidebarItem(folderName))) throw new Error(`No sidebar entry for folder "${folderName}" (${email})`);
  await browser.waitUntil(async () => (await folderHeaderText()).toLowerCase() === folderName.toLowerCase(), {
    timeout: 10_000, interval: 300, timeoutMsg: `Folder header never showed "${folderName}" after switching (${email})`,
  });
  if (wantAccountId) {
    // Re-check after the folder click: clicking a folder can re-enter
    // activateAccount, and a switch that races can land the folder on the
    // PREVIOUS account.
    await browser.waitUntil(async () => {
      const p = await activePair();
      return p?.accountId === wantAccountId && p?.mailbox === folderName;
    }, {
      timeout: 15_000, interval: 300,
      timeoutMsg: `Store never settled on ${email}/${folderName} (it says ${JSON.stringify(await activePair())})`,
    });
  }
  await waitForEmails();
  if (requireRows && (await visibleRowSubjects()).length === 0) {
    await clickSidebarItem(folderName);
    await browser.waitUntil(async () => (await visibleRowSubjects()).length > 0, {
      timeout: 20_000, interval: 500,
      timeoutMsg: `"${folderName}" (${email}) still empty on retry — cold-start folder fetch never produced rows`,
    });
  }
  // The store flips its active pair before the list repaints, so a snapshot
  // taken the instant the store settles can still be the PREVIOUS account's
  // rows. Wait for two consecutive identical reads before calling the switch
  // done — otherwise a caller compares one account's mail against another's
  // and reports it as missing.
  let previous = null;
  await browser.waitUntil(async () => {
    const current = JSON.stringify(await visibleRowSubjects());
    const settled = current === previous;
    previous = current;
    return settled;
  }, { timeout: 15_000, interval: 400, timeoutMsg: `Row list never settled after switching to ${email}/${folderName}` });
}

/**
 * Walk a list of `{ email, folder }` stops in order, then report what each one
 * rendered.
 *
 * This exists because a single switch away and back is not what breaks: state
 * that leaks across accounts (a tombstone, a selection, a cache write keyed to
 * the view that happens to be on screen) needs the view to move several times
 * before the wrong pair lines up. Run this after every mutating action, not
 * only at the end of a test.
 *
 * Returns `[{ email, folder, subjects }]` so a caller can assert on any stop,
 * including the ones it only passed through.
 */
export async function churnAccounts(stops) {
  const seen = [];
  for (const { email, folder, requireRows = true } of stops) {
    await switchToFolder(email, folder, { requireRows });
    seen.push({ email, folder, subjects: await visibleRowSubjects() });
  }
  return seen;
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

/**
 * A terminal `backup-progress` frame in the shape the old blocking
 * `backup_run_account` used to return.
 *
 * Legacy manual-wrapper progress mapping. Native scheduler manual promises
 * instead use exact retained request receipts; this helper does not schedule.
 * Duplicated rather than imported because that module pulls in the Zustand
 * stores, i18n and the Tauri API, none of which load in the wdio Node process.
 * Two fields are named for the progress frame they ride on rather than for
 * `BackupResult`: `completed_emails` is `emails_backed_up`, `last_error` is
 * `error_message`.
 */
function terminalFrameToResult(p = {}) {
  return {
    cancelled: p.cancelled === true,
    completed_folders: p.completed_folders || 0,
    emails_backed_up: p.completed_emails || 0,
    errors: p.errors || 0,
    success: p.success !== false,
    error_message: p.last_error || null,
    external_copy_ok: p.external_copy_ok !== false,
    external_copy_error: p.external_copy_error || null,
    external_copy_failed_count: p.external_copy_failed_count || 0,
  };
}

/**
 * Arm a page-side collector for terminal (`active: false`) `backup-progress`
 * frames, keyed by account, and clear whatever this account left behind.
 *
 * Always call this BEFORE the RPC that starts the run: the daemon can finish a
 * small backup in milliseconds, and a listener installed afterwards would miss
 * the only frame that ever reports the outcome. One listener per page — a
 * second `listen()` would file every frame twice.
 */
async function armBackupTerminal(accountId) {
  const armed = await browser.executeAsync((id, done) => {
    window.__E2E_BACKUP_TERMINAL__ = window.__E2E_BACKUP_TERMINAL__ || {};
    delete window.__E2E_BACKUP_TERMINAL__[id];
    if (window.__E2E_BACKUP_LISTENING__) { done(true); return; }
    window.__E2E_BACKUP_LISTENING__ = true;
    window.__TAURI__.event.listen('backup-progress', (e) => {
      const p = e.payload || {};
      if (p.active === false) window.__E2E_BACKUP_TERMINAL__[p.account_id] = p;
    }).then(() => done(true), (err) => {
      window.__E2E_BACKUP_LISTENING__ = false;
      done({ __error: String((err && err.message) || err) });
    });
  }, accountId);
  if (armed?.__error) throw new Error(`backup-progress listen failed: ${armed.__error}`);
}

/**
 * Wait for the terminal `backup-progress` frame of `accountId`'s current run
 * and return it in `BackupResult` shape.
 *
 * Only useful after `armBackupTerminal(accountId)`.
 */
async function awaitBackupTerminal(accountId, timeout) {
  let frame = null;
  await browser.waitUntil(async () => {
    frame = await browser.execute((id) => (window.__E2E_BACKUP_TERMINAL__ || {})[id] || null, accountId);
    return frame !== null;
  }, {
    timeout,
    interval: 250,
    timeoutMsg: `backup of ${accountId} never emitted a terminal backup-progress frame within ${timeout}ms`,
  });
  return terminalFrameToResult(frame);
}

/**
 * Run a full-account backup and return its outcome.
 *
 * `backup_run_account` is fire-and-forget since the Phase 3 remainder moved
 * the runners into the daemon: it answers `{runId}` in milliseconds and the
 * run's `BackupResult` never crosses the wire at all. The terminal
 * (`active: false`) `backup-progress` frame is the only place the outcome
 * reaches the app, so a spec that `await`ed the command and then read the
 * vault was asserting against a backup that had not started yet — which is
 * exactly how six of these specs failed on this branch's first mini run.
 *
 * @param {object} args - `backup_run_account` params: accountId, accountJson,
 *   backupPath, skipFolders.
 * @returns {Promise<object>} `BackupResult`-shaped: cancelled, success,
 *   completed_folders, emails_backed_up, errors, error_message, external_copy_*.
 */
export async function runBackupAndWait(args, { timeout = 180_000 } = {}) {
  await armBackupTerminal(args.accountId);
  const started = await browser.executeAsync((cmd, a, done) => {
    window.__TAURI__.core.invoke(cmd, a).then(done).catch((e) => done({ __error: String((e && e.message) || e) }));
  }, 'backup_run_account', args);
  if (started?.__error) throw new Error(`backup_run_account: ${started.__error}`);
  return awaitBackupTerminal(args.accountId, timeout);
}

/**
 * Start a backup without waiting for it, so the spec can interact with the run
 * in flight (hold a fetch, cancel it) — a pending `executeAsync` would hold the
 * one WebDriver session those follow-up commands need.
 *
 * Returns a `finish(timeout?)` that resolves the run's outcome, same shape as
 * `runBackupAndWait`.
 */
export async function startBackup(args) {
  await armBackupTerminal(args.accountId);
  await browser.execute((cmd, a) => {
    window.__E2E_BACKUP_RUN__ = window.__TAURI__.core.invoke(cmd, a)
      .catch((e) => ({ __error: String((e && e.message) || e) }));
  }, 'backup_run_account', args);
  return {
    finish: async (timeout = 180_000) => {
      const started = await browser.executeAsync((done) => { window.__E2E_BACKUP_RUN__.then(done); });
      if (started?.__error) throw new Error(`backup_run_account: ${started.__error}`);
      return awaitBackupTerminal(args.accountId, timeout);
    },
  };
}

/** Installs a font as Settings does (`origin: 'settings'`; the daemon refuses a call without it), over the real network. */
export async function installFont(family) {
  const rpc = (method, params) => browser.executeAsync((m, p, done) => {
    window.__TAURI__.core.invoke('daemon_rpc', { method: m, params: p })
      .then(done).catch((e) => done({ __error: String((e && e.message) || e) }));
  }, method, params);
  const answer = await rpc('fonts.download', { family, origin: 'settings' });
  if (answer?.__error || answer?.state === 'failed') throw new Error(`fonts.download ${family}: ${JSON.stringify(answer)}`);
  await browser.waitUntil(async () => ((await rpc('fonts.list', {}))?.fonts || []).some((f) => f.family === family),
    { timeout: 60_000, interval: 500, timeoutMsg: `${family} was never installed` });
}
