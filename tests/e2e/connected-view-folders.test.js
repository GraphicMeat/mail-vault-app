/**
 * E2E: an open view lists the folders its mail is in, right below its row.
 *
 * Two accounts, three archived messages: one in luke's INBOX, one in luke's
 * Sent, one in yoda's INBOX. One view finds all three; a second finds the same
 * minus anything in Sent.
 *
 *   - The first view, opened, shows Inbox (both accounts, 2) and Sent (1)
 *     below its row. Clicking Sent narrows the list to the Sent message;
 *     clicking Inbox to the two inbox ones, across both accounts; the view's
 *     own row brings all three back.
 *   - The second view shows Inbox and no Sent: luke HAS archived Sent mail,
 *     the view just finds none of it, and a folder it finds nothing in is
 *     not listed.
 *
 * The messages are archived first: a view finds what the search index holds,
 * and the index is built from the vault (see connected-view-hide).
 */
import { waitForApp, waitForEmails, switchToFolder, reloadApp } from './helpers.js';
import { clickSelectionAction } from './selectionBar.js';

const LUKE = 'luke@mock.test';
const YODA = 'yoda@mock.test';
const ALL_ID = 'e2e-view-folders-all';
const RECEIVED_ID = 'e2e-view-folders-received';

describe('Folders under an open view', function () {
  this.timeout(420_000);
  const picked = {};

  const rpc = (method, params) => browser.executeAsync((m, p, done) => {
    window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: m, params: p })
      .then((value) => done({ ok: true, value }), (error) => done({ ok: false, error: String(error?.message || error) }));
  }, method, params);

  /// Exact subject: "Luke message 3" is a substring of "Luke message 38".
  const exact = (s) => new RegExp(`${s}(?!\\d)`);

  const rows = () => browser.execute(() =>
    [...document.querySelectorAll('[data-testid="email-row"]')].map((row) => ({
      text: (row.innerText || '').replace(/\s*\n\s*/g, ' | ').trim(),
      icon: row.querySelector('[data-testid="msg-state-icon"]')?.getAttribute('data-state') || null,
    })));

  /// The subjects the open view put on screen (`views.evaluate` rows).
  const shown = () => browser.execute(() =>
    (window.__SEARCH_STORE__?.getState().searchResults || []).map((e) => e.subject || ''));

  const folderRows = (viewId) => browser.execute((id) => {
    const list = document.querySelector(`[data-testid="view-folders-${id}"]`);
    if (!list) return null;
    return [...list.querySelectorAll('button[data-testid^="view-folder-"]')].map((b) => ({
      key: b.dataset.testid.slice('view-folder-'.length),
      text: (b.textContent || '').trim(),
      current: b.getAttribute('aria-current') === 'true',
    }));
  }, viewId);

  const click = (testId) => browser.execute((id) => {
    const button = document.querySelector(`[data-testid="${id}"]`);
    button?.click();
    return !!button;
  }, testId);

  /// Archives one message of `folder` whose row matches `pattern` and is not
  /// in the vault yet, and returns its subject.
  const archiveOne = async (email, folder, pattern) => {
    await switchToFolder(email, folder);
    const fresh = (await rows()).filter((r) => pattern.test(r.text)
      && !r.icon?.startsWith('archived') && !r.icon?.startsWith('local-only'));
    if (!fresh.length) throw new Error(`no unarchived row matching ${pattern} in ${email} ${folder}: ${JSON.stringify(await rows())}`);
    const subject = fresh[fresh.length - 1].text.match(pattern)[0];
    const clicked = await browser.execute((source) => {
      const re = new RegExp(source);
      for (const row of document.querySelectorAll('[data-testid="email-row"]')) {
        if (!re.test(row.innerText || '')) continue;
        row.querySelector('input[type="checkbox"]')?.click();
        return true;
      }
      return false;
    }, exact(subject).source);
    expect(clicked).toBe(true);
    expect(await clickSelectionAction('archive')).toBe(true);
    await browser.waitUntil(async () => (await rows()).some((r) => exact(subject).test(r.text) && r.icon?.startsWith('archived')), {
      timeout: 60_000, interval: 300, timeoutMsg: `"${subject}" in ${email} ${folder} never became an archived row`,
    });
    await browser.execute(() => {
      for (const box of document.querySelectorAll('[data-testid="email-row"] input[type="checkbox"]')) {
        if (box.checked) box.click();
      }
    });
    return subject;
  };

  const waitShown = (want, notWant, why) => browser.waitUntil(async () => {
    const now = await shown();
    return want.every((s) => now.some((t) => exact(s).test(t))) && notWant.every((s) => !now.some((t) => exact(s).test(t)));
  }, { timeout: 30_000, interval: 300, timeoutMsg: why }).catch(async (error) => {
    throw new Error(`${error.message}; on screen: ${JSON.stringify(await shown())}`);
  });

  before(async function () {
    await waitForApp();
    await waitForEmails();
    // Every folder under the view, as this spec reads them, not the default Inbox + chevron.
    await browser.execute(() => window.__SETTINGS_STORE__.setState({ viewFolderMode: 'all' }));
    // Two-digit Luke messages: the pick connected-view-hide makes is never
    // archived, and the same rule keeps the two specs apart here.
    picked.lukeInbox = await archiveOne(LUKE, 'INBOX', /Luke message \d\d(?!\d)/);
    picked.lukeSent = await archiveOne(LUKE, 'Sent', /Sent message \d(?!\d)/);
    picked.yodaInbox = await archiveOne(YODA, 'INBOX', /Yoda message 90\d(?!\d)/);

    const ids = await browser.execute((emails) => {
      const accounts = window.__MAIL_STORE__?.getState().accounts || [];
      return emails.map((email) => accounts.find((a) => a.email === email)?.id || null);
    }, [LUKE, YODA]);
    expect(ids.every(Boolean)).toBe(true);
    const [lukeId, yodaId] = ids;
    const query = `${picked.lukeInbox} || ${picked.lukeSent} || ${picked.yodaInbox}`;

    const listedViews = await rpc('views.list', {});
    expect(listedViews.ok).toBe(true);
    for (const [id, name, extra] of [[ALL_ID, 'E2E folders all', {}], [RECEIVED_ID, 'E2E folders received', { excludeSpecial: ['\\Sent'] }]]) {
      const saved = await rpc('views.save', { view: {
        id, name, icon: 'mail', position: id === ALL_ID ? 0 : 1, builtin: null,
        def: { accounts: [lukeId, yodaId], query, ...extra },
      } });
      expect(saved.ok).toBe(true);
    }
    // The starters go: a starter open beside these is noise in the sidebar.
    for (const view of listedViews.value || []) {
      if (view.id === ALL_ID || view.id === RECEIVED_ID) continue;
      expect((await rpc('views.delete', { id: view.id })).ok).toBe(true);
    }

    // Until the index holds all three.
    const accounts = [{ accountId: lukeId, address: LUKE }, { accountId: yodaId, address: YODA }];
    let evaluated = null;
    await browser.waitUntil(async () => {
      evaluated = await rpc('views.evaluate', { viewId: ALL_ID, accounts });
      const subjects = (evaluated.value?.rows || []).map((r) => r.subject || '');
      return evaluated.ok && evaluated.value?.available === true
        && Object.values(picked).every((s) => subjects.some((t) => exact(s).test(t)));
    }, { timeout: 180_000, interval: 2000 }).catch(() => {
      throw new Error(`the view never found ${JSON.stringify(picked)}: ${JSON.stringify(evaluated)}`);
    });

    // The window loads its views at boot: reload so the sidebar lists these.
    await reloadApp();
    await waitForEmails();
    if (await browser.execute(() => document.querySelector('[data-testid="views-fold"]')?.getAttribute('aria-expanded') === 'false')) {
      await browser.execute(() => document.querySelector('[data-testid="views-fold"]').click());
    }
    await browser.waitUntil(async () => browser.execute((ids) =>
      ids.every((id) => !!document.querySelector(`[data-testid="view-row-${id}"]`)), [ALL_ID, RECEIVED_ID]),
    { timeout: 30_000, interval: 300, timeoutMsg: 'the sidebar never listed both views' });
  });

  after(async function () {
    await browser.execute(() => document.querySelector('[data-testid^="view-row-"][aria-current="true"]')?.click()).catch(() => {});
    await rpc('views.delete', { id: ALL_ID }).catch(() => {});
    await rpc('views.delete', { id: RECEIVED_ID }).catch(() => {});
  });

  it('lists no folders under a view that is not open', async function () {
    expect(await folderRows(ALL_ID)).toBe(null);
    expect(await folderRows(RECEIVED_ID)).toBe(null);
  });

  it('shows Inbox and Sent below the open view, and narrows the list to the one clicked', async function () {
    expect(await click(`view-row-${ALL_ID}`)).toBe(true);
    await waitShown(Object.values(picked), [], 'the view never listed all three messages');

    let folders = null;
    await browser.waitUntil(async () => {
      folders = await folderRows(ALL_ID);
      return !!folders?.some((f) => f.key === 'inbox') && folders.some((f) => f.key === 'sent');
    }, { timeout: 30_000, interval: 300 }).catch(() => {
      throw new Error(`the open view never listed Inbox and Sent: ${JSON.stringify(folders)}`);
    });
    // Right below the view's own row, Inbox first.
    expect(await browser.execute((id) =>
      document.querySelector(`[data-testid="view-row-${id}"]`)?.nextElementSibling?.dataset.testid, ALL_ID)).toBe(`view-folders-${ALL_ID}`);
    expect(folders[0].key).toBe('inbox');
    expect(folders[0].text).toMatch(/^Inbox\s*\d+$/);
    expect(folders.find((f) => f.key === 'sent').text).toMatch(/^Sent\s*\d+$/);
    // The view finds only inbox and sent mail: nothing else is listed.
    expect(folders.map((f) => f.key).sort()).toEqual(['inbox', 'sent']);

    expect(await click('view-folder-sent')).toBe(true);
    await waitShown([picked.lukeSent], [picked.lukeInbox, picked.yodaInbox], 'Sent did not narrow the view to the sent message');
    expect((await folderRows(ALL_ID)).find((f) => f.key === 'sent').current).toBe(true);
    expect(await browser.execute((id) =>
      document.querySelector(`[data-testid="view-row-${id}"]`)?.getAttribute('aria-current'), ALL_ID)).toBe(null);

    // Inbox is one folder across both accounts.
    expect(await click('view-folder-inbox')).toBe(true);
    await waitShown([picked.lukeInbox, picked.yodaInbox], [picked.lukeSent], 'Inbox did not narrow the view to both accounts\' inbox mail');

    // The view's own row: all of it again, and the folders stay.
    expect(await click(`view-row-${ALL_ID}`)).toBe(true);
    await waitShown(Object.values(picked), [], 'the view row did not bring the whole view back');
    expect((await folderRows(ALL_ID)).some((f) => f.current)).toBe(false);
  });

  it('lists no Sent under a view that finds no sent mail', async function () {
    expect(await click(`view-row-${RECEIVED_ID}`)).toBe(true);
    await waitShown([picked.lukeInbox, picked.yodaInbox], [picked.lukeSent], 'the received view never listed its two messages');
    let folders = null;
    await browser.waitUntil(async () => {
      folders = await folderRows(RECEIVED_ID);
      return !!folders?.some((f) => f.key === 'inbox');
    }, { timeout: 30_000, interval: 300 }).catch(() => {
      throw new Error(`the received view never listed Inbox: ${JSON.stringify(folders)}`);
    });
    expect(folders.map((f) => f.key)).toEqual(['inbox']);
    expect(await browser.execute(() => !!document.querySelector('[data-testid="view-folder-sent"]'))).toBe(false);
    // The other view, no longer open, shows none of its folders.
    expect(await folderRows(ALL_ID)).toBe(null);
  });
});
