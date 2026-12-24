/**
 * E2E: Delete everywhere from a saved view on a Gmail account.
 *
 * Gmail keeps a vault copy per label folder (INBOX and [Gmail]/All Mail here),
 * and a view reads the search index, not a folder list. The field reports
 * this covers (view "Komunaliniai"):
 *
 *   1. Delete everywhere of an INBOX copy removed it and its All Mail twin's
 *      file, but the twin's index row stayed (All Mail is only partly cached,
 *      so the index keeps a gone file's row as "evicted"): the message stayed
 *      in the view and could not be deleted again.
 *   2. Delete everywhere of an All Mail copy whose header row was never cached
 *      (partial cache, folder identity cached, hint without native identity)
 *      was refused as errors.bulkIdentityUncertain: "1 was skipped because
 *      this mailbox needs to resync".
 *   3. Delete everywhere of a vault INBOX copy whose server copy another
 *      client already moved to Trash did nothing.
 *   4. No toast may say "needs to resync" for a delete the app can finish.
 *
 * Every case asserts the row leaves the view at once, the view's count drops,
 * a fresh evaluation of the view (and re-opening it) does not bring it back,
 * the daemon's outcome for the target (not refused), and what the server holds.
 *
 * wdio.gmail.conf.js only: the account, its label model and the 700-message
 * All Mail come from tests/e2e/gmailViewFixture.js.
 */
import { ImapFlow } from 'imapflow';
import { readdirSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MOCK_PASSWORD, appDataDir } from './mockImap.js';
import { waitForApp, reloadApp, waitForEmails } from './helpers.js';
import { clickSelectionAction, selectionActionReady, CONFIRM_DIALOG } from './selectionBar.js';
import { listRows, toggleRows, clearSelection } from './listRows.js';
import { GMAIL_ACCOUNT_ID, GMAIL_EMAIL, GMAIL_ALL_MAIL, GMAIL_TRASH, GMAIL_TARGETS, VIEW_TOKEN } from './gmailViewFixture.js';

const VIEW_ID = 'e2e-view-komunaliniai';
const HIDE_BUDGET_MS = 1000;
const T = GMAIL_TARGETS;
// What the vault holds once set up: `twin` in INBOX and All Mail, `allMail`
// in All Mail only (as a backup of All Mail leaves it), `trashed` in INBOX.
// The view lists a Gmail message once: `twinAll` is drawn as `twinInbox`'s
// row, and shows only once that copy is gone (finding 1).
const COPIES = {
  twinInbox: { subject: T.twin.subject, mailbox: 'INBOX', uid: T.twin.inboxUid },
  twinAll: { subject: T.twin.subject, mailbox: GMAIL_ALL_MAIL, uid: T.twin.allMailUid },
  allMailAll: { subject: T.allMail.subject, mailbox: GMAIL_ALL_MAIL, uid: T.allMail.allMailUid },
  trashedInbox: { subject: T.trashed.subject, mailbox: 'INBOX', uid: T.trashed.inboxUid },
};
// The copies the header cache lists but the vault never stored: a view holds
// server-only mail too (header-only index rows, 0a9fede32), so All Mail's
// `trashed`, listed when All Mail was opened, is in it.
const LISTED_ONLY = {
  trashedAll: { subject: T.trashed.subject, mailbox: GMAIL_ALL_MAIL, uid: T.trashed.allMailUid },
};
const LISTED = [COPIES.twinInbox, COPIES.allMailAll, COPIES.trashedInbox];

describe('Delete everywhere from a view on a Gmail account', function () {
  this.timeout(900_000);
  const preconditions = {};

  // ── The server, behind the app's back ──────────────────────────────────

  async function withServer(fn) {
    const { host, port } = browser.mockImap[0];
    const client = new ImapFlow({ host, port, secure: false, auth: { user: GMAIL_EMAIL, pass: MOCK_PASSWORD }, logger: false });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.logout();
    }
  }

  /** Where the server holds `subject`: { mailbox: [uid] } over INBOX, All Mail and Trash. */
  const serverHolds = (subject) => withServer(async (client) => {
    const out = {};
    for (const mailbox of ['INBOX', GMAIL_ALL_MAIL, GMAIL_TRASH]) {
      const lock = await client.getMailboxLock(mailbox);
      try {
        out[mailbox] = await client.search({ subject }, { uid: true });
      } finally {
        lock.release();
      }
    }
    return out;
  });

  // ── The app ────────────────────────────────────────────────────────────

  const rpc = (method, params) => browser.executeAsync((m, p, done) => {
    window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: m, params: p })
      .then((value) => done({ ok: true, value }), (error) => done({ ok: false, error: String(error?.message || error) }));
  }, method, params);

  const command = (name, args) => browser.executeAsync((n, a, done) => {
    window.__TAURI_INTERNALS__.invoke(n, a)
      .then((value) => done({ ok: true, value }), (error) => done({ ok: false, error: String(error?.message || error) }));
  }, name, args);

  const ACCOUNTS = [{ accountId: GMAIL_ACCOUNT_ID, address: GMAIL_EMAIL }];
  const evaluate = () => rpc('views.evaluate', { viewId: VIEW_ID, accounts: ACCOUNTS });
  /**
   * Anti-vacuity: the view lists a message once, so its rows cannot say that
   * the other copies are there to be deleted. Each copy is asked for itself, by
   * folder and uid: the Message-ID its index row holds (`views.holding` reads
   * only), the uids the server lists, and its vault file (an index row may be a
   * header alone). A copy and its twins are one message.
   */
  const indexedAs = async ({ mailbox, uid }) => {
    const reply = await rpc('views.holding', { accounts: ACCOUNTS, accountId: GMAIL_ACCOUNT_ID, mailbox, uid });
    return reply.value?.available ? reply.value.messageId : null;
  };
  const inVault = ({ mailbox, uid }) => {
    const root = join(appDataDir(browser.testDataDir), 'Maildir', GMAIL_ACCOUNT_ID);
    const dir = readdirSync(root).find((d) => (mailbox === 'INBOX' ? d === 'INBOX' : /All_Mail/i.test(d)));
    const cur = dir && join(root, dir, 'cur');
    return !!cur && existsSync(cur) && readdirSync(cur).some((name) => parseInt(name, 10) === uid);
  };
  async function expectCopiesPresent(copies, why) {
    const ids = await Promise.all(copies.map(indexedAs));
    const held = await serverHolds(copies[0].subject);
    const files = copies.map(inVault);
    console.log(`[view-gmail] ${why}: indexed ${JSON.stringify(ids)}, server ${JSON.stringify(held)}, vault ${JSON.stringify(files)}`);
    expect(ids[0]).toBeTruthy();
    expect(ids).toEqual(copies.map(() => ids[0]));
    for (const c of copies) expect(held[c.mailbox]).toEqual([c.uid]);
    expect(files).toEqual(copies.map((c) => Object.values(COPIES).includes(c)));
  }
  const daemonCount = async () => (await rpc('views.counts', { accounts: ACCOUNTS })).value?.[VIEW_ID] ?? 0;
  const badge = () => browser.execute((id) => {
    const el = document.querySelector(`[data-testid="view-count-${id}"]`);
    return el ? Number((el.textContent || '').trim()) : 0;
  }, VIEW_ID);

  /** The header-cache row(s) the app holds at `uids` in `mailbox`. */
  const cachedRows = async (mailbox, uids) => {
    const reply = await rpc('load_email_cache_by_uids', { accountId: GMAIL_ACCOUNT_ID, mailbox, uids, envelope: true });
    if (!reply.ok) return { error: reply.error };
    let value = reply.value;
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* as is */ } }
    const rows = Array.isArray(value) ? value : value?.emails || [];
    return { uids: rows.map((r) => r.uid) };
  };

  const domRows = async () => (await listRows()).filter((r) => r.subject.startsWith(VIEW_TOKEN));

  const storeRows = () => browser.execute((token) =>
    (window.__SEARCH_STORE__?.getState().searchResults || [])
      .filter((e) => (e.subject || '').startsWith(token))
      .map((e) => ({ subject: e.subject, mailbox: e._mailbox, uid: e.uid,
        // Diagnostics: what a delete's hint is built from.
        messageId: e.messageId ?? e.message_id ?? null, hasMessageIdField: Object.hasOwn(e, 'messageId') || Object.hasOwn(e, 'message_id'),
        nativeIdentity: !!e._nativeIdentity, source: e.source ?? null })), VIEW_TOKEN);

  const same = (a, b) => a.subject === b.subject && Number(a.uid) === Number(b.uid);
  const inStore = (rows, copy) => rows.some((r) => same(r, copy) && r.mailbox === copy.mailbox);

  /** Pick these rows of a folder list by clicking them (subject and uid). */
  async function pickDom(copies, action) {
    await clearSelection();
    expect(await toggleRows(copies.map((c) => c.subject))).toBe(copies.length);
    const picked = (await listRows()).filter((r) => r.selected);
    expect(picked.length).toBe(copies.length);
    expect(copies.every((c) => picked.some((r) => same(r, c)))).toBe(true);
    await browser.waitUntil(() => selectionActionReady(action),
      { timeout: 10_000, interval: 200, timeoutMsg: `the selection bar never offered "${action}"` });
  }

  /**
   * Pick exactly these copies, by folder and uid, the way a click on a row
   * does (`setEmailsSelected` with the view's own row): the list may draw a
   * Gmail message's label twins as one row, so not every copy has a row.
   */
  async function pick(copies, action) {
    await clearSelection();
    await browser.execute(() => window.__MAIL_STORE__.getState().clearSelection?.());
    const picked = await browser.execute((wanted) => {
      const rows = (window.__SEARCH_STORE__?.getState().searchResults || [])
        .filter((e) => wanted.some((w) => w.mailbox === e._mailbox && w.uid === Number(e.uid) && w.subject === e.subject));
      window.__MAIL_STORE__.getState().setEmailsSelected(rows, true);
      return rows.length;
    }, copies.map(({ subject, uid, mailbox }) => ({ subject, uid, mailbox })));
    expect(picked).toBe(copies.length);
    await browser.waitUntil(async () => browser.execute((n) => window.__MAIL_STORE__.getState().selectedEmailIds?.size === n, copies.length),
      { timeout: 10_000, interval: 200, timeoutMsg: `${JSON.stringify(copies)} never became the selection` });
    await browser.waitUntil(() => selectionActionReady(action),
      { timeout: 10_000, interval: 200, timeoutMsg: `the selection bar never offered "${action}"` });
  }

  const waitDialog = (why) => browser.waitUntil(async () => browser.execute((sel) => {
    const dialog = document.querySelector(sel);
    const buttons = dialog ? [...dialog.querySelectorAll('button')] : [];
    return buttons.length > 0 && buttons[buttons.length - 1].offsetHeight > 0;
  }, CONFIRM_DIALOG), { timeout: 10_000, interval: 100, timeoutMsg: why });

  /** Confirm and stamp, in the page, when the copies left the DOM and the view's rows. */
  const confirmAndTime = (copies, label) => browser.executeAsync((wanted, wantedLabel, sel, done) => {
    const dialog = document.querySelector(sel);
    const buttons = dialog ? [...dialog.querySelectorAll('button')] : [];
    const confirm = buttons.find((b) => (b.textContent || '').trim() === wantedLabel) || null;
    if (!confirm) { done({ error: `no "${wantedLabel}" button; saw ${JSON.stringify(buttons.map((b) => (b.textContent || '').trim()))}` }); return; }
    const match = (subject, uid) => wanted.some((w) => w.subject === subject && w.uid === Number(uid));
    const inDom = () => [...document.querySelectorAll('[data-testid="email-row"]')]
      .some((row) => match((row.querySelector('[data-testid="row-subject"]')?.textContent || '').trim(), row.getAttribute('data-uid')));
    const inStoreNow = () => (window.__SEARCH_STORE__?.getState().searchResults || []).some((e) => match(e.subject, e.uid));
    const out = { domGoneMs: null, storeGoneMs: null };
    let t0 = null;
    let finished = false;
    const observer = new MutationObserver(() => check());
    const unsubscribe = window.__SEARCH_STORE__?.subscribe(() => check());
    const finish = () => {
      if (finished) return;
      finished = true;
      observer.disconnect();
      unsubscribe?.();
      done(out);
    };
    function check() {
      if (t0 === null || finished) return;
      const now = Math.round(performance.now() - t0);
      if (out.domGoneMs === null && !inDom()) out.domGoneMs = now;
      if (out.storeGoneMs === null && !inStoreNow()) out.storeGoneMs = now;
      if (out.domGoneMs !== null && out.storeGoneMs !== null) finish();
    }
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    setTimeout(() => { check(); finish(); }, 6000);
    t0 = performance.now();
    confirm.click();
    check();
  }, copies.map(({ subject, uid }) => ({ subject, uid })), label, CONFIRM_DIALOG);

  /** Every toast text the page showed since the last reset (window.__e2eToasts). */
  const toasts = () => browser.execute(() => [...(window.__e2eToasts || [])]);
  /** Every message the store's toast channel (`error`) carried since the last reset. */
  const storeErrors = () => browser.execute(() => [...(window.__e2eStoreErrors || [])]);
  const resetToasts = () => browser.execute(() => { window.__e2eToasts = new Set(); window.__e2eStoreErrors = []; });
  /** Record every non-null `error` the mail store takes: the channel the purge's outcome toast uses. */
  const watchStoreErrors = () => browser.execute(() => {
    window.__e2eStoreErrors = [];
    window.__e2eStoreErrorsOff?.();
    window.__e2eStoreErrorsOff = window.__MAIL_STORE__.subscribe((state, prev) => {
      if (state.error && state.error !== prev?.error) window.__e2eStoreErrors.push(String(state.error));
    });
    return typeof window.__e2eStoreErrorsOff === 'function';
  });

  /** The daemon's record of the last bulk run: its purge targets. */
  const lastPurge = async () => {
    const status = await rpc('bulk.status', {});
    return status.value;
  };

  /**
   * Open the whole view (again): a click on a closed view opens its Inbox, the
   * next one the whole view, and one more closes it, so click until the view's
   * own row is the selection.
   */
  const openView = async () => {
    const isOpen = () => browser.execute((id) =>
      document.querySelector(`[data-testid="view-row-${id}"]`)?.getAttribute('aria-current') === 'true', VIEW_ID);
    await browser.waitUntil(async () => {
      await browser.execute((id) => document.querySelector(`[data-testid="view-row-${id}"]`)?.click(), VIEW_ID);
      await browser.pause(700);
      return isOpen();
    }, { timeout: 15_000, interval: 300, timeoutMsg: 'the view did not become the open one' });
    // The row marks the view as open at its Inbox too; the title tells them apart.
    const title = () => browser.execute(() => document.querySelector('[data-testid="mailbox-title"]')?.textContent.trim() || '');
    if ((await title()) !== VIEW_TOKEN) {
      await browser.execute((id) => document.querySelector(`[data-testid="view-row-${id}"]`)?.click(), VIEW_ID);
    }
    await browser.waitUntil(async () => (await title()) === VIEW_TOKEN,
      { timeout: 15_000, interval: 300, timeoutMsg: 'the view never opened whole' });
  };

  /**
   * One Delete everywhere of `copies` from the open view, with every check:
   * the rows go at once, the toast never asks for a resync, the message stays
   * gone after a fresh evaluation and a re-open, by any of its copies (`gone`:
   * `copies` and their twins), and the header, the badge and the rows count the
   * same messages without a view switch.
   */
  async function deleteEverywhere(copies, gone, why) {
    const countBefore = await daemonCount();
    const badgeBefore = await badge();
    // Anti-vacuity: the view finds the message before the delete, once.
    const found = (await evaluate()).value?.rows || [];
    for (const c of copies) expect(found.filter((r) => r.subject === c.subject).map((r) => [r._mailbox, r.uid])).toEqual([[c.mailbox, c.uid]]);
    const before = await storeRows();
    console.log(`[view-gmail] ${why}: rows before ${JSON.stringify(before.filter((r) => copies.some((c) => same(r, c) && r.mailbox === c.mailbox)))}`);

    await resetToasts();
    await pick(copies, 'deleteEverywhere');
    expect(await clickSelectionAction('deleteEverywhere')).toBe(true);
    await waitDialog(`${why}: the Delete everywhere confirmation never appeared`);
    const timed = await confirmAndTime(copies, 'Delete everywhere');
    console.log(`[view-gmail] ${why}: ${JSON.stringify(timed)}`);
    expect(timed.error).toBeUndefined();
    expect(timed.domGoneMs).not.toBeNull();
    expect(timed.storeGoneMs).not.toBeNull();
    expect(timed.domGoneMs).toBeLessThanOrEqual(HIDE_BUDGET_MS);

    // The run lands: the daemon's view of the copies, then the toasts.
    let evaluated = null;
    await browser.waitUntil(async () => {
      evaluated = await evaluate();
      const rows = evaluated.value?.rows || [];
      return evaluated.ok && evaluated.value?.available === true
        && gone.every((c) => !rows.some((r) => r.subject === c.subject));
    }, { timeout: 90_000, interval: 2000 }).catch(async () => {
      throw new Error(`${why}: the view still finds ${JSON.stringify((evaluated?.value?.rows || [])
        .filter((r) => (r.subject || '').startsWith(VIEW_TOKEN)).map((r) => [r.subject, r._mailbox, r.uid]))}; `
        + `bulk.status ${JSON.stringify(await lastPurge())}; toasts ${JSON.stringify(await toasts())}; store messages ${JSON.stringify(await storeErrors())}`);
    });
    // Toasts settle after the run; give the retry path its time too.
    await browser.pause(4000);
    const seen = await toasts();
    const errors = await storeErrors();
    console.log(`[view-gmail] ${why}: toasts ${JSON.stringify(seen)}; store messages ${JSON.stringify(errors)}`);
    // The store's toast channel is the one the purge's outcome ("skipped
    // because this mailbox needs to resync") goes through; the DOM is a second look.
    expect(errors.filter((text) => /resync/i.test(text))).toEqual([]);
    expect(seen.filter((text) => /resync/i.test(text))).toEqual([]);

    // Not back in the open view, nor after re-opening it.
    const after = await storeRows();
    for (const c of gone) expect(inStore(after, c)).toBe(false);
    // The header is what the rows are: no "of" a number that is not there.
    const header = await browser.execute(() => document.querySelector('[data-testid="email-list-count"]')?.textContent.trim());
    expect(Number.parseInt(header, 10) || 0).toBe(after.length);
    expect(header).not.toMatch(/\bof\b/);
    await openView();
    await browser.pause(1500);
    const reopened = await storeRows();
    for (const c of gone) expect(inStore(reopened, c)).toBe(false);

    // The count drops (it counts messages, not copies: logged).
    await browser.waitUntil(async () => (await daemonCount()) < countBefore,
      { timeout: 30_000, interval: 1000 }).catch(async () => {
      throw new Error(`${why}: the view counted ${await daemonCount()} after, ${countBefore} before`);
    });
    await browser.waitUntil(async () => (await badge()) < badgeBefore,
      { timeout: 30_000, interval: 500 }).catch(async () => {
      throw new Error(`${why}: the sidebar badge read ${await badge()} after, ${badgeBefore} before`);
    });
    console.log(`[view-gmail] ${why}: count ${countBefore} -> ${await daemonCount()}, badge ${badgeBefore} -> ${await badge()}`);
    await clearSelection();
  }

  before(async function () {
    await waitForApp();
    await waitForEmails();
    // The badge this spec compares with the daemon's total shows totals, not the default unread.
    await browser.execute(() => window.__SETTINGS_STORE__.setState({ viewCountMode: 'total' }));
    expect((browser.mockAccounts || []).some((a) => a.id === GMAIL_ACCOUNT_ID)).toBe(true);

    // Watch every toast for the whole run (the bottom and top docks, and any alert/status).
    await browser.execute(() => {
      window.__e2eToasts = new Set();
      const record = () => {
        for (const el of document.querySelectorAll('[data-toast-dock] > *, [role="alert"], [role="status"]')) {
          const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (text) window.__e2eToasts.add(text);
        }
      };
      window.__e2eToastObserver?.disconnect();
      window.__e2eToastObserver = new MutationObserver(record);
      window.__e2eToastObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
      record();
    });

    // 1. The INBOX copies into the vault.
    // One account: the store, not the sidebar's account rows, picks the folder.
    await browser.execute((id) => window.__MAIL_STORE__.getState().activateAccount(id, 'INBOX'), GMAIL_ACCOUNT_ID);
    const inboxCopies = [COPIES.twinInbox, COPIES.trashedInbox];
    await browser.waitUntil(async () => {
      const rows = await domRows();
      return inboxCopies.every((c) => rows.some((r) => same(r, c)));
    }, { timeout: 60_000, interval: 500, timeoutMsg: 'the Gmail INBOX never listed the targets' });
    await pickDom(inboxCopies, 'archive');
    expect(await clickSelectionAction('archive')).toBe(true);
    await browser.waitUntil(async () => {
      const rows = await domRows();
      return inboxCopies.every((c) => rows.find((r) => same(r, c))?.state?.startsWith('archived'));
    }, { timeout: 120_000, interval: 500, timeoutMsg: 'the INBOX targets never became archived rows' });
    await clearSelection();

    // 2. All Mail opened once: its newest page is cached, the targets are not.
    await browser.execute((id, mailbox) => window.__MAIL_STORE__.getState().activateAccount(id, mailbox), GMAIL_ACCOUNT_ID, GMAIL_ALL_MAIL);
    await browser.waitUntil(async () => browser.execute(() =>
      [...document.querySelectorAll('[data-testid="email-row"] [data-testid="row-subject"]')].some((s) => /Gmail filler/.test(s.textContent || ''))),
    { timeout: 60_000, interval: 500, timeoutMsg: 'All Mail never listed its newest mail' });
    const meta = await rpc('load_email_cache_meta', { accountId: GMAIL_ACCOUNT_ID, mailbox: GMAIL_ALL_MAIL });
    preconditions.allMailMeta = meta.ok ? { nativeIdentity: !!(typeof meta.value === 'string' ? JSON.parse(meta.value) : meta.value)?.nativeIdentity } : meta;

    // 3. The All Mail copies of `twin` and `allMail` into the vault, by uid,
    // the way a backup or Hoarder stores them: no list row is ever cached.
    const archived = await browser.executeAsync((id, mailbox, uids, done) => {
      const account = window.__MAIL_STORE__.getState().accounts.find((a) => a.id === id);
      window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: 'archive_emails', params: { accountId: id, accountJson: JSON.stringify(account), mailbox, uids } })
        .then((value) => done({ ok: true, value }), (error) => done({ ok: false, error: String(error?.message || error) }));
    }, GMAIL_ACCOUNT_ID, GMAIL_ALL_MAIL, [COPIES.twinAll.uid, COPIES.allMailAll.uid]);
    console.log(`[view-gmail] archive of the All Mail copies: ${JSON.stringify(archived)}`);
    expect(archived.ok).toBe(true);
    // archive_emails caches the rows it archives and stamps the folder's
    // generation (.uidvalidity). The field's All Mail copies had neither: a
    // partly cached All Mail never listed them, and the folder carried no
    // stamp (the daemon refused exactly that as "needs to resync"). Both are
    // put back that way here, the rows through the cache's own removal and
    // the stamp by hand; which writer leaves them unstamped is not known.
    preconditions.allMailRowsAfterArchive = await cachedRows(GMAIL_ALL_MAIL, [COPIES.twinAll.uid, COPIES.allMailAll.uid]);
    const dropped = await rpc('save_email_cache', { accountId: GMAIL_ACCOUNT_ID, mailbox: GMAIL_ALL_MAIL,
      data: JSON.stringify({ removedUids: [COPIES.twinAll.uid, COPIES.allMailAll.uid] }) });
    expect(dropped.ok).toBe(true);
    preconditions.allMailRowsCached = await cachedRows(GMAIL_ALL_MAIL, [COPIES.twinAll.uid, COPIES.allMailAll.uid]);
    const root = join(appDataDir(browser.testDataDir), 'Maildir', GMAIL_ACCOUNT_ID);
    preconditions.vaultDirsBefore = readdirSync(root).map((dir) => ({ dir, stamp: existsSync(join(root, dir, '.uidvalidity')) ? readFileSync(join(root, dir, '.uidvalidity'), 'utf-8').trim() : null }));
    const allMailDir = readdirSync(root).find((dir) => /All_Mail/i.test(dir));
    expect(allMailDir).toBeTruthy();
    rmSync(join(root, allMailDir, '.uidvalidity'), { force: true });
    preconditions.allMailStamped = existsSync(join(root, allMailDir, '.uidvalidity'));
    expect(preconditions.allMailStamped).toBe(false);
    console.log(`[view-gmail] preconditions: ${JSON.stringify(preconditions)}`);
    // Finding 2's shape: a partly cached All Mail with no row at the targets.
    expect(preconditions.allMailRowsCached.uids).toEqual([]);

    // 4. The view, through the daemon, and the window reloaded to list it.
    const listed = await rpc('views.list', {});
    expect(listed.ok).toBe(true);
    const saved = await rpc('views.save', { view: {
      id: VIEW_ID, name: VIEW_TOKEN, icon: 'mail', position: 0, builtin: null,
      def: { accounts: [GMAIL_ACCOUNT_ID], mailboxes: [], query: VIEW_TOKEN },
    } });
    expect(saved.ok).toBe(true);
    for (const view of listed.value || []) {
      if (view.id !== VIEW_ID) expect((await rpc('views.delete', { id: view.id })).ok).toBe(true);
    }
    let evaluated = null;
    const key = (c) => `${c.subject}|${c.mailbox}|${Number(c.uid)}`;
    const wanted = LISTED.map(key).sort();
    await browser.waitUntil(async () => {
      evaluated = await evaluate();
      const held = (evaluated.value?.rows || []).map((r) => key({ subject: r.subject, mailbox: r._mailbox, uid: r.uid })).sort();
      return evaluated.ok && evaluated.value?.available === true && JSON.stringify(held) === JSON.stringify(wanted);
    }, { timeout: 180_000, interval: 2000 }).catch(() => {
      throw new Error(`the view never held exactly its ${LISTED.length} messages, each once: ${JSON.stringify(evaluated?.value?.rows?.map((r) => [r.subject, r._mailbox, r.uid]) ?? evaluated)}`);
    });
    // Every copy has a row of its own in the index, drawn by the view or not.
    const everyCopy = [...Object.values(COPIES), ...Object.values(LISTED_ONLY)];
    let missing = everyCopy;
    await browser.waitUntil(async () => {
      const ids = await Promise.all(everyCopy.map(indexedAs));
      missing = everyCopy.filter((_, i) => !ids[i]);
      return missing.length === 0;
    }, { timeout: 60_000, interval: 1000 }).catch(() => {
      throw new Error(`the index never held ${JSON.stringify(missing)}`);
    });

    await reloadApp();
    await waitForEmails();
    if (await browser.execute(() => document.querySelector('[data-testid="views-fold"]')?.getAttribute('aria-expanded') === 'false')) {
      await browser.execute(() => document.querySelector('[data-testid="views-fold"]').click());
    }
    await browser.waitUntil(async () => browser.execute((id) => !!document.querySelector(`[data-testid="view-row-${id}"]`), VIEW_ID),
      { timeout: 30_000, interval: 300, timeoutMsg: 'the sidebar never listed the view' });
    // The reload dropped the observer: watch again.
    await browser.execute(() => {
      window.__e2eToasts = new Set();
      const record = () => {
        for (const el of document.querySelectorAll('[data-toast-dock] > *, [role="alert"], [role="status"]')) {
          const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (text) window.__e2eToasts.add(text);
        }
      };
      window.__e2eToastObserver = new MutationObserver(record);
      window.__e2eToastObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    expect(await watchStoreErrors()).toBe(true);
    // Anti-vacuity for the watcher: a message set on the store is recorded.
    await browser.execute(() => window.__MAIL_STORE__.setState({ error: 'e2e watcher probe' }));
    expect(await storeErrors()).toContain('e2e watcher probe');
    await browser.execute(() => window.__MAIL_STORE__.setState({ error: null }));
    await openView();
    // The view's rows hold every copy; the list may draw Gmail's label twins
    // as one row, so the DOM is only logged.
    await browser.waitUntil(async () => {
      const store = await storeRows();
      return LISTED.every((c) => inStore(store, c));
    }, { timeout: 30_000, interval: 300 }).catch(async () => {
      throw new Error(`the open view never held every copy: rows ${JSON.stringify(await storeRows())}, list ${JSON.stringify(await domRows())}`);
    });
    console.log(`[view-gmail] open view: rows ${JSON.stringify((await storeRows()).map((r) => [r.mailbox, r.uid]))}, list ${JSON.stringify((await domRows()).map((r) => [r.subject, r.uid]))}`);
    await browser.waitUntil(async () => (await badge()) > 0,
      { timeout: 30_000, interval: 500, timeoutMsg: 'the sidebar badge never counted the view' });
    console.log(`[view-gmail] set up: count ${await daemonCount()}, badge ${await badge()}`);
  });

  after(async function () {
    await browser.execute(() => window.__e2eToastObserver?.disconnect()).catch(() => {});
    await rpc('views.delete', { id: VIEW_ID }).catch(() => {});
    console.log(`[view-gmail] preconditions: ${JSON.stringify(preconditions)}`);
  });

  it('deletes an uncached, unstamped All Mail copy everywhere: no resync, gone from the view and the server', async function () {
    await expectCopiesPresent([COPIES.allMailAll], 'before the all mail delete');
    await deleteEverywhere([COPIES.allMailAll], [COPIES.allMailAll], 'all mail copy');
    let held = null;
    await browser.waitUntil(async () => {
      held = await serverHolds(T.allMail.subject);
      return Object.values(held).every((uids) => uids.length === 0);
    }, { timeout: 60_000, interval: 1000 }).catch(() => {
      throw new Error(`the server still holds the All Mail target: ${JSON.stringify(held)}`);
    });
  });

  it('deletes an INBOX copy everywhere: its partly cached All Mail twin leaves the view for good', async function () {
    await expectCopiesPresent([COPIES.twinInbox, COPIES.twinAll], 'before the twin delete');
    await deleteEverywhere([COPIES.twinInbox], [COPIES.twinInbox, COPIES.twinAll], 'inbox copy with an all mail twin');
    let held = null;
    await browser.waitUntil(async () => {
      held = await serverHolds(T.twin.subject);
      return Object.values(held).every((uids) => uids.length === 0);
    }, { timeout: 60_000, interval: 1000 }).catch(() => {
      throw new Error(`the server still holds the twin target: ${JSON.stringify(held)}`);
    });
    // A hard reload rebuilds every list from the daemon: still gone.
    await reloadApp();
    await waitForEmails();
    await watchStoreErrors();
    await openView();
    await browser.pause(2000);
    const rows = await storeRows();
    expect(inStore(rows, COPIES.twinInbox) || inStore(rows, COPIES.twinAll)).toBe(false);
  });

  it('deletes a vault INBOX copy whose server copy is already in Trash: gone from the view', async function () {
    // Asked before the move: a sync after it may drop the listed copy's row.
    await expectCopiesPresent([COPIES.trashedInbox, LISTED_ONLY.trashedAll], 'before another client trashes it');
    // Another client moves it to the Bin: Gmail takes every label copy with it.
    await withServer(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        await client.messageMove(String(T.trashed.inboxUid), GMAIL_TRASH, { uid: true });
      } finally {
        lock.release();
      }
    });
    const held = await serverHolds(T.trashed.subject);
    expect(held.INBOX).toEqual([]);
    expect(held[GMAIL_TRASH].length).toBe(1);

    await deleteEverywhere([COPIES.trashedInbox], [COPIES.trashedInbox, LISTED_ONLY.trashedAll], 'inbox copy already in trash');
    // Whether the Trash copy goes too is not asserted: logged for the record.
    console.log(`[view-gmail] server after the trashed delete: ${JSON.stringify(await serverHolds(T.trashed.subject))}`);
  });
});
