/**
 * Visual check of the Outlook / Thunderbird import: the options dialog after
 * a scan of workshop.pst, and the nested "On this computer" tree a Thunderbird
 * import as separate folders leaves, in light and dark at 1280 and 375 wide.
 * Native window captures (scripts/screenshots/capture.js) into
 * HARNESS_SHOTS_OUT or .artifacts. Not a test: it asserts only that each
 * screen was reached.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeSettings, switchToFolder, waitForApp, waitForEmails } from './helpers.js';
import { openTab } from './mockBilling.js';
import { usePremiumPlan } from './premiumPlan.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSHOP_PST = resolve(HERE, '../../src-core/tests/fixtures/mail_import/workshop.pst');
const LUKE = 'luke@mock.test';
const wait = (predicate, message, timeout = 30000) => browser.waitUntil(predicate, { timeout, interval: 200, timeoutMsg: message });

const tbMessage = (subject) => ['From - Mon Jan  1 00:00:00 2024', 'X-Mozilla-Status: 0001', 'From: Thunderbird <tb@example.test>',
  `To: ${LUKE}`, `Subject: ${subject}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
  `Message-ID: <${subject.replaceAll(' ', '-')}@example.test>`, '', `${subject} - body`, '', ''].join('\r\n');

function writeProfile(dir) {
  const root = join(dir, 'Thunderbird.default-release');
  const local = join(root, 'Mail', 'Local Folders');
  mkdirSync(join(local, 'Inbox.sbd'), { recursive: true });
  mkdirSync(join(local, 'Archives.sbd'), { recursive: true });
  writeFileSync(join(root, 'prefs.js'), 'user_pref("mail.server.server1.directory-rel", "[ProfD]Mail/Local Folders");\n');
  for (const [file, subject] of [['Inbox', 'Quarterly numbers'], ['Inbox.sbd/Projects', 'Kickoff notes'], ['Archives', ''], ['Archives.sbd/2025', 'Old invoice']]) {
    writeFileSync(join(local, file), subject ? tbMessage(subject) : '');
    writeFileSync(join(local, `${file}.msf`), '// mork');
  }
  return root;
}

async function setMode(theme) {
  await browser.execute((value) => {
    if (document.documentElement.getAttribute('data-theme') === value) return;
    [...document.querySelectorAll('button')]
      .find((b) => /^switch to (light|dark) mode$/i.test((b.getAttribute('aria-label') || b.title || '').trim()))?.click();
  }, theme);
  await wait(() => browser.execute((v) => document.documentElement.getAttribute('data-theme') === v, theme), `Theme ${theme} did not apply`);
}

async function shot(name, selector, capture, activateAppWindow) {
  await wait(() => browser.execute((s) => { const el = document.querySelector(s); return !!el && el.getBoundingClientRect().height > 0; }, selector), `${name}: ${selector} not reached`);
  activateAppWindow();
  await browser.pause(600);
  capture(name);
}

async function openOptions() {
  await openTab('Backup & Restore', 'Import & Export');
  await browser.execute((p) => { window.__MV_MAIL_IMPORT_SOURCE__ = p; }, WORKSHOP_PST);
  await wait(() => browser.execute(() => {
    const b = document.querySelector('[data-testid="mail-import-open"]');
    if (!b || b.offsetHeight === 0) return false;
    b.click();
    return true;
  }), 'the import button never showed');
  await wait(() => browser.execute(() => !!document.querySelector('[data-testid="mail-import-pick-outlook"]')), 'the dialog never opened');
  await browser.execute(() => document.querySelector('[data-testid="mail-import-pick-outlook"]').click());
  await wait(() => browser.execute(() => !!document.querySelector('[data-testid="mail-import-summary"]')), 'the scan never answered', 60000);
}

describe('Mail import capture', function () {
  this.timeout(600000);
  let work = null;
  after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

  it('captures the dialog and the nested tree', async function () {
    await waitForApp();
    await waitForEmails();
    await usePremiumPlan();
    const out = resolve(process.env.HARNESS_SHOTS_OUT || '.artifacts');
    mkdirSync(out, { recursive: true });
    process.env.SHOTS_APP_BINARY = resolve('target/debug/mailvault');
    process.env.SHOTS_OUT = out;
    const { capture, activateAppWindow } = await import('../../scripts/screenshots/capture.js');

    // A nested tree to draw: a Thunderbird profile imported as separate folders.
    work = mkdtempSync(join(tmpdir(), 'mv-mail-import-capture-'));
    const profile = writeProfile(work);
    await switchToFolder(LUKE, 'INBOX');
    await openTab('Backup & Restore', 'Import & Export');
    await browser.execute((p) => { window.__MV_MAIL_IMPORT_SOURCE__ = p; }, profile);
    await wait(() => browser.execute(() => { const b = document.querySelector('[data-testid="mail-import-open"]'); if (!b) return false; b.click(); return true; }), 'no import button');
    await wait(() => browser.execute(() => { const b = document.querySelector('[data-testid="mail-import-pick-thunderbird"]'); if (!b) return false; b.click(); return true; }), 'no dialog');
    await wait(() => browser.execute(() => !!document.querySelector('[data-testid="mail-import-summary"]')), 'no scan', 60000);
    await browser.execute(() => document.querySelector('[data-testid="mail-import-mode-folders"]').click());
    await browser.execute(() => document.querySelector('[data-testid="mail-import-start"]').click());
    await wait(() => browser.execute(() => document.querySelector('[data-testid="mail-import-job"]')?.getAttribute('data-state') === 'done'), 'the import never finished', 120000);
    await closeSettings();
    const listed = await browser.executeAsync((id, done) => window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: 'list_local_folders', params: { accountId: id } }).then(done, (e) => done({ e: String(e) })),
      browser.mockAccounts.find((a) => a.email === LUKE).id);
    const paths = listed.map((f) => f.name);
    await browser.execute((ps) => window.__SETTINGS_STORE__.getState().setExpandedFolders?.(window.__MAIL_STORE__.getState().activeAccountId, new Set(ps)), paths);
    const projects = paths.find((p) => p.endsWith('/Inbox/Projects'));
    assert.ok(projects, `no nested folder in ${JSON.stringify(paths)}`);
    await browser.execute((p) => window.__MAIL_STORE__.getState().activateAccount(window.__MAIL_STORE__.getState().activeAccountId, p), projects);

    for (const [w, h] of [[1280, 900], [375, 800]]) {
      await browser.setWindowRect(0, 0, w, h);
      for (const theme of ['light', 'dark']) {
        await setMode(theme);
        await browser.execute(() => document.querySelector('[data-testid="local-folders"]')?.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await shot(`mail-import-tree-${w}-${theme}`, w > 600 ? '[data-testid="local-folders"]' : 'body', capture, activateAppWindow);
        await openOptions();
        await shot(`mail-import-dialog-${w}-${theme}`, '[data-testid="mail-import-dialog"]', capture, activateAppWindow);
        await browser.execute(() => [...document.querySelectorAll('[data-testid="mail-import-dialog"] button')].find((b) => b.textContent.trim() === 'Cancel')?.click());
        await closeSettings();
      }
    }
    // The chip mid-run is not captured: the fixture finishes in well under a second.
  });
});
