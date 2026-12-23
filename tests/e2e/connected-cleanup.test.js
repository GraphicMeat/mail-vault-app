import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { waitForApp, waitForEmails, closeSettings } from './helpers.js';
import { appDataDir } from './mockImap.js';
import { openTab, setPremium } from './mockBilling.js';

// DOM clicks avoid WKWebView's incomplete WebDriver element-handle support.
async function clickText(selector, text) {
  await browser.waitUntil(() => browser.execute((selector, text) =>
    [...document.querySelectorAll(selector)].some(el => el.textContent.trim() === text),
  selector, text), { timeout: 15_000, timeoutMsg: `Missing cleanup control: ${text}` });
  await browser.execute((selector, text) => {
    [...document.querySelectorAll(selector)].find(el => el.textContent.trim() === text).click();
  }, selector, text);
}

// Seed classification metadata in the isolated test HOME. Preview fetching
// and archiving still use the real backend and mock IMAP server.
// The daemon keys a classification by its message's Message-ID, and Cleanup acts
// on uid 39 only while that message is still under it (mockImap.js `message`).
const MESSAGE_ID = '<mock-39-luke@mock.test>';

describe('Email Cleanup account reads', function () {
  this.timeout(120_000);
  before(async () => {
    await waitForApp();
    await waitForEmails();
    await setPremium(true);
    const accountId = browser.mockAccounts[0].id;
    await browser.waitUntil(() => browser.executeAsync(async done => {
      const status = await window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: 'classification.status', params: {} });
      done(status.status !== 'Running');
    }), { timeout: 30_000 });
    // Classifications live in app.db now; the old per-account JSON file is
    // imported once per data dir and never read again. app.db is shared by
    // two processes (WAL, no exclusive lock), so a third writer just waits.
    const entry = {
      category: 'newsletter', importance: 'low', action: 'archive', confidence: 0.99,
      classified_at: '2026-01-01T00:00:00Z', model_used: 'test', source: 'UserOverride',
      snapshot: { uid: 39, mailbox: 'INBOX', subject: 'Cleanup E2E result',
        from: 'sender@mock.test', date: '2099-01-01T00:00:00Z' },
    };
    const db = new DatabaseSync(join(appDataDir(browser.testDataDir), 'app.db'));
    try {
      db.exec('PRAGMA busy_timeout=5000');
      db.prepare('INSERT OR REPLACE INTO classifications(account_id, email_key, entry_json) VALUES (?, ?, ?)')
        .run(accountId, MESSAGE_ID, JSON.stringify(entry));
    } finally {
      db.close();
    }
    // The daemon drops a row it cannot decode, silently: prove it reads this one
    // back, or a shape mismatch surfaces later as a "Missing cleanup control".
    const seeded = await browser.executeAsync((id, messageId, done) => {
      window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: 'classification.results', params: { accountId: id } })
        .then((rows) => done((rows || []).some(r => r.messageId === messageId)), () => done(false));
    }, accountId, MESSAGE_ID);
    expect(seeded).toBe(true);
    await browser.execute(id => {
      window.__SETTINGS_STORE__.setState({ threadSortOrder: 'newest-first' });
      window.__MAIL_STORE__.getState().activateAccount(id, 'INBOX');
      const original = window.__TAURI__;
      window.__CLEANUP_TEST__ = { original, calls: [] };
      const invoke = async (command, args) => {
        // Force the uncached path regardless of background caching. Task 2.6:
        // maildir_read_light moved to the daemon, so the app now calls it as
        // `daemon_rpc` with the method inside `args`, not as a bare command.
        if (command === 'daemon_rpc' && args?.method === 'maildir_read_light' && args?.params?.accountId === id && args?.params?.uid === 39) return null;
        // Task 5.4a: imap_get_email_light moved to the daemon as well, so it
        // arrives as `daemon_rpc` too; recorded normalized like bulk.start.
        if (command === 'daemon_rpc' && args?.method === 'imap_get_email_light') {
          window.__CLEANUP_TEST__.calls.push({ command: 'imap_get_email_light', args: args.params });
        }
        // Cleanup's Archive is a daemon bulk run (`archive_and_delete`): a
        // verified vault copy first, then the server copy goes. The daemon
        // reads the account itself, so no account travels with the call.
        if (command === 'daemon_rpc' && args?.method === 'bulk.start') {
          window.__CLEANUP_TEST__.calls.push({ command: 'bulk.start', args: args.params });
        }
        return original.core.invoke(command, args);
      };
      window.__TAURI__ = { ...original, core: { ...original.core, invoke } };
      if (window.__TAURI__.core.invoke !== invoke) throw new Error('Cannot install cleanup preview fixture');
    }, accountId);
  });
  afterEach(async function () {
    if (this.currentTest.state === 'failed') {
      console.log('Cleanup diagnostics', await browser.execute(() => ({
        text: document.querySelector('[data-testid="settings-page"]')?.innerText,
        calls: window.__CLEANUP_TEST__?.calls,
      })));
    }
  });
  after(async () => {
    await closeSettings();
    await browser.execute(() => {
      if (window.__CLEANUP_TEST__) {
        window.__TAURI__ = window.__CLEANUP_TEST__.original;
        delete window.__CLEANUP_TEST__;
      }
    });
    await setPremium(false);
  });

  it('opens an uncached result using the active account', async () => {
    await openTab('Email Cleanup');
    await clickText('p', 'Cleanup E2E result');
    await browser.waitUntil(() => browser.execute(() =>
      window.__CLEANUP_TEST__.calls.some(c => c.command === 'imap_get_email_light' && c.args.uid === 39)
    ), { timeout: 15_000, timeoutMsg: 'Cleanup never fetched the uncached preview through IMAP' });
    const call = await browser.execute(() => window.__CLEANUP_TEST__.calls.find(c => c.command === 'imap_get_email_light'));
    expect(call.args.account.id).toBe(browser.mockAccounts[0].id);
    expect(call.args.mailbox).toBe('INBOX');
    await browser.waitUntil(() => browser.execute(() => {
      const body = document.querySelector('pre');
      return !!body?.textContent?.trim();
    }), { timeout: 15_000, timeoutMsg: 'Cleanup preview did not render the fetched message body' });
  });

  it('archives a selected result after confirmation', async () => {
    await openTab('Email Cleanup');
    await browser.waitUntil(() => browser.execute(() =>
      [...document.querySelectorAll('p')].some(el => el.textContent === 'Cleanup E2E result')
    ), { timeout: 15_000 });
    await browser.execute(() => {
      const subject = [...document.querySelectorAll('p')].find(el => el.textContent === 'Cleanup E2E result');
      subject.parentElement.parentElement.querySelector('input[type="checkbox"]').click();
    });
    await clickText('button', 'Archive (1)');
    await browser.execute(() => {
      const dialog = [...document.querySelectorAll('[role="alertdialog"], [role="dialog"]')].find(el => el.textContent.includes('Archive emails?'));
      [...dialog.querySelectorAll('button')].find(el => el.textContent.trim() === 'Archive').click();
    });
    await browser.waitUntil(() => browser.execute(() =>
      window.__CLEANUP_TEST__.calls.some(c => c.command === 'bulk.start')
    ), { timeout: 15_000, timeoutMsg: 'Cleanup never started archiving after confirmation' });
    const call = await browser.execute(() => window.__CLEANUP_TEST__.calls.find(c => c.command === 'bulk.start'));
    expect(call.args.type).toBe('archive_and_delete');
    expect(call.args.scope.accountId).toBe(browser.mockAccounts[0].id);
    expect(call.args.scope.keys).toEqual([39]);
    expect(call.args.scope.mailbox).toBe('INBOX');
    await browser.waitUntil(() => browser.execute(() =>
      ![...document.querySelectorAll('button')].some(el => el.textContent.trim() === 'Archive (1)')
    ), {
      timeout: 30_000, timeoutMsg: 'Cleanup did not finish the archive operation and clear selection',
    });
    // A refused run clears the selection as well. Only a finished one leaves an
    // archived vault copy and takes the message off Cleanup's list.
    let archived;
    await browser.waitUntil(async () => {
      archived = await browser.executeAsync((accountId, done) => {
        window.__CLEANUP_TEST__.original.core.invoke('daemon_rpc', { method: 'maildir_list', params: { accountId, mailbox: 'INBOX', requireFlag: 'archived' } })
          .then((list) => done((list || []).map((m) => m.uid)), (error) => done([String(error)]));
      }, browser.mockAccounts[0].id);
      return archived.includes(39);
    }, { timeout: 30_000, timeoutMsg: 'Cleanup cleared the selection, but the vault holds no archived copy of the message' });
    await browser.waitUntil(() => browser.execute(() =>
      ![...document.querySelectorAll('p')].some(el => el.textContent === 'Cleanup E2E result')
    ), { timeout: 30_000, timeoutMsg: 'The archived message never left the Cleanup list' });
    const saved = await browser.executeAsync(async (accountId, done) => {
      try {
        done(await window.__CLEANUP_TEST__.original.core.invoke('daemon_rpc', { method: 'maildir_read_light', params: { accountId, mailbox: 'INBOX', uid: 39 } }));
      } catch (error) { done({ error: String(error) }); }
    }, browser.mockAccounts[0].id);
    expect(saved.subject).toBe('Luke message 39');
  });
});
