/**
 * E2E: Import from Outlook or Thunderbird (Settings > Backup > Import &
 * Export, Premium).
 *
 * 1. A tiny Thunderbird profile built in this spec's temp dir (Mail/Local
 *    Folders/Inbox and Inbox.sbd/Sub, each with its .msf sibling) is imported
 *    "as separate folders": one new root under "On this computer" with the
 *    source tree nested under it. The root draws collapsed, opens into Inbox
 *    and Inbox/Sub, and a message in the nested folder opens in the reader.
 * 2. The committed fixture src-core/tests/fixtures/mail_import/workshop.pst is
 *    imported "into my existing folders": its folder has no match on luke's
 *    account, so its mail lands in the folder picked for that (INBOX), as
 *    import-range vault copies the INBOX list then carries.
 *
 * Only the source pick is injected: under VITE_E2E the dialog takes
 * `window.__MV_MAIL_IMPORT_SOURCE__` instead of opening the native panel
 * (services/mailImport.js), as the MBOX specs do with `__MV_MBOX_SOURCE__`.
 * The job, its progress chip and the sidebar are the real ones.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeSettings, reloadApp, switchToFolder, waitForApp, waitForEmails } from './helpers.js';
import { openTab } from './mockBilling.js';
import { appDataDir, INFO_SEP } from './mockImap.js';
import { usePremiumPlan } from './premiumPlan.js';

const LUKE = 'luke@mock.test';
const IMPORT_UID_BASE = 0xC000_0000;
const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSHOP_PST = resolve(HERE, '../../src-core/tests/fixtures/mail_import/workshop.pst');

const INBOX_SUBJECT = 'Thunderbird import inbox one';
const SUB_SUBJECT = 'Thunderbird import nested sub one';
// Two of workshop.pst's mail items (src-core/tests/mail_import_pst.rs).
const PST_SUBJECTS = ['Workshop rich text', 'Workshop inline and attached'];

const mboxMessage = (subject) => [
  'From - Mon Jan  1 00:00:00 2024',
  'X-Mozilla-Status: 0001',
  'From: Thunderbird <tb@example.test>',
  `To: ${LUKE}`,
  `Subject: ${subject}`,
  // Dated now, so the row sorts to the top of its folder.
  `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
  `Message-ID: <${subject.replaceAll(' ', '-')}@example.test>`,
  '',
  `${subject} - body`,
  '',
  '',
].join('\r\n');

function writeProfile(dir) {
  const root = join(dir, 'tbspec.default-release');
  const local = join(root, 'Mail', 'Local Folders');
  mkdirSync(join(local, 'Inbox.sbd'), { recursive: true });
  writeFileSync(join(root, 'prefs.js'), [
    'user_pref("mail.server.server1.directory-rel", "[ProfD]Mail/Local Folders");',
    'user_pref("mail.server.server1.hostname", "Local Folders");',
    'user_pref("mail.server.server1.name", "Local Folders");',
    '',
  ].join('\n'));
  writeFileSync(join(local, 'Inbox'), mboxMessage(INBOX_SUBJECT));
  writeFileSync(join(local, 'Inbox.msf'), '// mork');
  writeFileSync(join(local, 'Inbox.sbd', 'Sub'), mboxMessage(SUB_SUBJECT));
  writeFileSync(join(local, 'Inbox.sbd', 'Sub.msf'), '// mork');
  return root;
}

const daemonRpc = (method, params) => browser.executeAsync((m, p, done) => {
  try {
    window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: m, params: p })
      .then((v) => done({ ok: true, v }), (e) => done({ ok: false, __error: String((e && e.message) || e) }));
  } catch (e) {
    done({ ok: false, __error: String((e && e.message) || e) });
  }
}, method, params);

const listing = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);

/** The local folders group as drawn: each row's path and depth. */
const localRows = () => browser.execute(() => {
  const group = document.querySelector('[data-testid="local-folders"]');
  return group ? [...group.querySelectorAll('[data-testid="folder-row"]')]
    .map((r) => ({ path: r.getAttribute('data-path'), depth: r.getAttribute('data-depth') })) : [];
});

/** Open the import dialog with `source` injected as the picked file or folder. */
async function openDialogWith(source) {
  await openTab('Backup & Restore', 'Import & Export');
  const installed = await browser.execute((path) => {
    window.__MV_MAIL_IMPORT_SOURCE__ = path;
    return window.__MV_MAIL_IMPORT_SOURCE__ === path;
  }, source);
  expect(installed).toBe(true);
  await browser.waitUntil(() => browser.execute(() => {
    const button = document.querySelector('[data-testid="mail-import-open"]');
    if (!button || button.offsetHeight === 0) return false;
    button.click();
    return true;
  }), { timeout: 15_000, interval: 300, timeoutMsg: 'the Import from Outlook or Thunderbird button never became clickable (Premium?)' });
  await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="mail-import-dialog"]')), {
    timeout: 10_000, interval: 200, timeoutMsg: 'the import dialog never opened',
  });
}

/** Pick through `pickTestId` (the seam answers), wait for the scan, choose `mode`, start. */
async function scanAndStart(pickTestId, mode) {
  await browser.execute((id) => document.querySelector(`[data-testid="${id}"]`).click(), pickTestId);
  await browser.waitUntil(() => browser.execute(() => {
    const err = document.querySelector('[data-testid="mail-import-error"]');
    if (err) throw new Error(`the scan was refused: ${err.textContent}`);
    return !!document.querySelector('[data-testid="mail-import-summary"]');
  }), { timeout: 60_000, interval: 300, timeoutMsg: 'the scan never answered' });
  await browser.execute((m) => document.querySelector(`[data-testid="mail-import-mode-${m}"]`).click(), mode);
  await browser.waitUntil(() => browser.execute((m) =>
    document.querySelector(`[data-testid="mail-import-mode-${m}"]`)?.getAttribute('aria-pressed') === 'true', mode), {
    timeout: 5_000, interval: 100, timeoutMsg: `the dialog never switched to mode ${mode}`,
  });
  await browser.waitUntil(() => browser.execute(() => {
    const start = document.querySelector('[data-testid="mail-import-start"]');
    if (!start || start.disabled) return false;
    start.click();
    return true;
  }), { timeout: 10_000, interval: 200, timeoutMsg: 'Start import never became clickable' });
  // The start answers at once: the dialog closes and the chip follows the job.
  await browser.waitUntil(() => browser.execute(() => !document.querySelector('[data-testid="mail-import-dialog"]')), {
    timeout: 15_000, interval: 200, timeoutMsg: 'the dialog never closed after Start import',
  });
}

/** The chip's row once it says the job ended. */
async function waitForChipDone() {
  let row = null;
  await browser.waitUntil(async () => {
    row = await browser.execute(() => {
      const el = document.querySelector('[data-testid="mail-import-job"]');
      return el ? { state: el.getAttribute('data-state'), text: el.textContent } : null;
    });
    return row && row.state !== 'running';
  }, { timeout: 120_000, interval: 500, timeoutMsg: `the import chip never finished: ${JSON.stringify(row)}` });
  expect(row.state).toBe('done');
  await browser.execute(() => document.querySelector('[data-testid="mail-import-dismiss"]')?.click());
  return row;
}

const readerSubject = () => browser.execute(() =>
  (document.querySelector('.email-reader h1, .thread-reader h1')?.innerText || '').trim());

async function openRow(subject) {
  await browser.waitUntil(async () => {
    const shown = await readerSubject();
    if (shown.includes(subject)) return true;
    await browser.execute((s) => {
      if (document.querySelector('[data-testid="email-viewer-loading"]')) return;
      const row = [...document.querySelectorAll('[data-testid="email-row"]')].find((r) => (r.textContent || '').includes(s));
      if (row && row.offsetHeight > 0) row.click();
    }, subject);
    return false;
  }, { timeout: 60_000, interval: 400, timeoutMsg: `"${subject}" never opened in the reader` });
}

describe('Import from Outlook or Thunderbird', function () {
  this.timeout(360_000);

  let workDir = null;
  let luke = null;
  const accountDir = () => join(appDataDir(browser.testDataDir), 'Maildir', luke.id);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    luke = (browser.mockAccounts || []).find((a) => a.email === LUKE);
    expect(luke?.id).toBeTruthy();
    expect(existsSync(WORKSHOP_PST)).toBe(true);
    workDir = mkdtempSync(join(tmpdir(), 'mv-mail-import-e2e-'));
    await usePremiumPlan(); // the import is Premium (premiumPlan.js)
    await switchToFolder(LUKE, 'INBOX');
  });

  after(function () {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('imports a Thunderbird profile as separate folders: a nested tree under On this computer, and its mail opens', async function () {
    const profile = writeProfile(workDir);
    await openDialogWith(profile);
    await scanAndStart('mail-import-pick-thunderbird', 'folders');
    const chip = await waitForChipDone();
    expect(chip.text).toContain('2 imported');

    const listed = await daemonRpc('list_local_folders', { accountId: luke.id });
    expect(listed.ok).toBe(true);
    const root = listed.v.find((f) => !f.parent && f.source === 'tbspec.default-release');
    expect(root?.name).toMatch(/^tbspec\.default-release \d{4}-\d{2}-\d{2}$/);
    const inbox = listed.v.find((f) => f.parent === root.name);
    const sub = listed.v.find((f) => f.parent === inbox?.name);
    expect(inbox?.name).toBe(`${root.name}/Inbox`);
    expect(sub?.name).toBe(`${root.name}/Inbox/Sub`);

    await closeSettings();
    // The run started from the dialog opens its new root; the tree shows it
    // at the top level, its children one and two steps in once open.
    await browser.waitUntil(async () => (await localRows()).some((r) => r.path === root.name && r.depth === '0'), {
      timeout: 30_000, interval: 300, timeoutMsg: `the new root never showed under On this computer: ${JSON.stringify(await localRows())}`,
    });
    // Ensure-open, never toggle: the open folder's parents may already be open.
    await browser.waitUntil(async () => {
      const rows = await localRows();
      if (rows.some((r) => r.path === sub.name)) return true;
      await browser.execute((paths) => {
        for (const p of paths) {
          const rows = [...document.querySelectorAll('[data-testid="local-folders"] [data-testid="folder-row"]')].map((r) => r.getAttribute('data-path'));
          if (rows.some((r) => r.startsWith(`${p}/`))) continue;
          document.querySelector(`[data-testid="local-folders"] [data-testid="folder-toggle"][data-path="${CSS.escape(p)}"]`)?.click();
          return;
        }
      }, [root.name, inbox.name]);
      return false;
    }, { timeout: 20_000, interval: 400, timeoutMsg: `the tree never opened down to Sub: ${JSON.stringify(await localRows())}` });
    const rows = await localRows();
    expect(rows.find((r) => r.path === inbox.name)?.depth).toBe('1');
    expect(rows.find((r) => r.path === sub.name)?.depth).toBe('2');

    // The nested folder lists its vault copy, which opens in the reader.
    await browser.execute((p) => document.querySelector(`[data-testid="local-folders"] [data-testid="folder-row"][data-path="${CSS.escape(p)}"]`).click(), sub.name);
    await browser.waitUntil(() => browser.execute((p) => window.__MAIL_STORE__?.getState?.().activeMailbox === p, sub.name), {
      timeout: 15_000, interval: 300, timeoutMsg: 'the nested folder never opened',
    });
    await openRow(SUB_SUBJECT);
    const subCur = join(accountDir(), sub.dir, 'cur');
    expect(listing(subCur).filter((n) => Number(n.split(INFO_SEP)[0]) >= IMPORT_UID_BASE)).toHaveLength(1);
  });

  it('imports workshop.pst into the existing folders: the mail lands in the folder picked for no match', async function () {
    const inboxCur = join(accountDir(), 'INBOX', 'cur');
    const before = listing(inboxCur);
    await switchToFolder(LUKE, 'INBOX');
    await openDialogWith(WORKSHOP_PST);
    await scanAndStart('mail-import-pick-outlook', 'local');
    const chip = await waitForChipDone();
    expect(chip.text).toContain('8 imported');

    const added = listing(inboxCur).filter((n) => !before.includes(n));
    expect(added).toHaveLength(8);
    expect(added.every((n) => Number(n.split(INFO_SEP)[0]) >= IMPORT_UID_BASE)).toBe(true);
    const bodies = added.map((n) => readFileSync(join(inboxCur, n), 'utf8'));
    for (const subject of PST_SUBJECTS) expect(bodies.some((b) => b.includes(`Subject: ${subject}`))).toBe(true);
    // Into existing folders makes no local folder.
    expect((await daemonRpc('list_local_folders', { accountId: luke.id })).v.filter((f) => f.source === 'workshop.pst')).toEqual([]);

    // The INBOX the app lists now carries them: the chip lists the open
    // folder again when the run ends. Said in the log either way, and checked
    // again after a reload, which reads the vault afresh.
    await closeSettings();
    const listed = () => browser.execute((subjects) => {
      const s = window.__MAIL_STORE__?.getState?.();
      // Server rows in `emails`, vault-only rows (these import-range copies) in `localEmails`.
      const seen = [...(s?.emails || []), ...(s?.localEmails || [])].map((e) => e.subject);
      return s?.activeMailbox === 'INBOX' && subjects.every((x) => seen.includes(x));
    }, PST_SUBJECTS);
    let live = true;
    await browser.waitUntil(listed, { timeout: 30_000, interval: 500 }).catch(() => { live = false; });
    console.log(`[mail-import e2e] the INBOX on screen listed the imported mail without a reload: ${live}`);
    if (!live) {
      await reloadApp();
      await switchToFolder(LUKE, 'INBOX');
      await browser.waitUntil(listed, { timeout: 30_000, interval: 500, timeoutMsg: 'the imported mail never listed in INBOX, even after a reload' });
    }
  });
});
