/**
 * E2E: an open view lists the folders its mail is in, right below its row.
 *
 * Two accounts, three archived messages: one in luke's INBOX, one in luke's
 * Sent, one in yoda's INBOX. One view finds all three; a second finds the same
 * minus anything in Sent.
 *
 *   - Clicking a view opens it at its Inbox (both accounts' inbox mail),
 *     folded: no folder listed, the view's row marked, a chevron beside it,
 *     and the list titled "<view> - Inbox". The chevron unfolds every folder,
 *     the Inbox marked; Sent narrows the list to the Sent message and the
 *     title to "<view> - Sent", and folding again lists none, the view marked.
 *   - Unfolded, the view's own row brings the whole view back, and a second
 *     click closes it.
 *   - The second view finds no Sent mail: folded too, its Inbox behind the chevron.
 *   - The badge shows the view's unread by default, its total or both
 *     (unread/total) as set; "Inbox only" drops the chevron, "All folders"
 *     lists every folder with none.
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
  let lukeId = null;
  let yodaId = null;

  const setSettings = (values) => browser.execute((v) => window.__SETTINGS_STORE__.setState(v), values);
  const chevron = (viewId) => browser.execute((id) =>
    document.querySelector(`[data-testid="view-folders-fold-${id}"]`)?.getAttribute('aria-expanded') ?? null, viewId);
  const title = () => browser.execute(() => document.querySelector('[data-testid="mailbox-title"]')?.textContent ?? null);
  const waitTitle = (want, why) => browser.waitUntil(async () => (await title()) === want, { timeout: 10_000, interval: 200 })
    .catch(async () => { throw new Error(`${why}: ${JSON.stringify(await title())}`); });
  const rowCurrent = (viewId) => browser.execute((id) =>
    document.querySelector(`[data-testid="view-row-${id}"]`)?.getAttribute('aria-current') ?? null, viewId);
  const waitFolders = async (viewId, keys, why) => {
    let folders = null;
    await browser.waitUntil(async () => {
      folders = await folderRows(viewId);
      return JSON.stringify((folders || []).map((f) => f.key).sort()) === JSON.stringify([...keys].sort());
    }, { timeout: 30_000, interval: 300 }).catch(() => {
      throw new Error(`${why}: ${JSON.stringify(folders)}`);
    });
    return folders;
  };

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
    // The defaults this spec is about, whatever an earlier spec left set.
    await setSettings({ viewFolderMode: 'fold', viewCountMode: 'unread', viewFoldersOpen: {} });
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
    [lukeId, yodaId] = ids;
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
    await setSettings({ viewFolderMode: 'fold', viewCountMode: 'unread', viewFoldersOpen: {} }).catch(() => {});
    await browser.execute(() => document.querySelector('[data-testid^="view-row-"][aria-current="true"]')?.click()).catch(() => {});
    await rpc('views.delete', { id: ALL_ID }).catch(() => {});
    await rpc('views.delete', { id: RECEIVED_ID }).catch(() => {});
  });

  it('lists no folders under a view that is not open', async function () {
    expect(await folderRows(ALL_ID)).toBe(null);
    expect(await folderRows(RECEIVED_ID)).toBe(null);
  });

  it('opens a view at its Inbox, folded: the view marked and titled "<view> - Inbox"', async function () {
    expect(await click(`view-row-${ALL_ID}`)).toBe(true);
    await waitShown([picked.lukeInbox, picked.yodaInbox], [picked.lukeSent], 'the view did not open at its Inbox');
    await browser.waitUntil(async () => (await chevron(ALL_ID)) === 'false', { timeout: 30_000, interval: 300, timeoutMsg: 'no folded chevron beside the open view' });
    expect(await folderRows(ALL_ID)).toBe(null);
    // Folded, the view is the selection; the title names the folder.
    expect(await rowCurrent(ALL_ID)).toBe('true');
    await waitTitle('E2E folders all - Inbox', 'the title did not name the Inbox');
  });

  it('unfolds every folder with the chevron, and lists none when folded again', async function () {
    expect(await click(`view-folders-fold-${ALL_ID}`)).toBe(true);
    const folders = await waitFolders(ALL_ID, ['inbox', 'sent'], 'the chevron did not unfold every folder');
    expect(folders.find((f) => f.key === 'inbox').current).toBe(true);
    expect(await chevron(ALL_ID)).toBe('true');
    expect(await rowCurrent(ALL_ID)).toBe(null);
    // Unfolding is not opening: the list still shows the Inbox.
    await waitShown([picked.lukeInbox, picked.yodaInbox], [picked.lukeSent], 'the chevron changed what the view shows');

    expect(await click('view-folder-sent')).toBe(true);
    await waitShown([picked.lukeSent], [picked.lukeInbox, picked.yodaInbox], 'Sent did not narrow the view to the sent message');
    expect((await folderRows(ALL_ID)).find((f) => f.key === 'sent').current).toBe(true);
    await waitTitle('E2E folders all - Sent', 'the title did not name Sent');

    expect(await click(`view-folders-fold-${ALL_ID}`)).toBe(true);
    await browser.waitUntil(async () => (await chevron(ALL_ID)) === 'false', { timeout: 10_000, interval: 200, timeoutMsg: 'the chevron did not fold' });
    expect(await folderRows(ALL_ID)).toBe(null);
    expect(await rowCurrent(ALL_ID)).toBe('true');
    await waitTitle('E2E folders all - Sent', 'folding changed the title');

    // Unfolded again for the next case: the row goes back to the whole view from a folder.
    expect(await click(`view-folders-fold-${ALL_ID}`)).toBe(true);
    await waitFolders(ALL_ID, ['inbox', 'sent'], 'the chevron did not unfold again');
  });

  it('the view row opens the whole view from a folder, and closes it from there', async function () {
    expect(await click(`view-row-${ALL_ID}`)).toBe(true);
    await waitShown(Object.values(picked), [], 'the view row did not bring the whole view back');
    expect((await folderRows(ALL_ID)).some((f) => f.current)).toBe(false);
    expect(await rowCurrent(ALL_ID)).toBe('true');
    await waitTitle('E2E folders all', 'the whole view is not titled by its name alone');

    expect(await click(`view-row-${ALL_ID}`)).toBe(true);
    await browser.waitUntil(async () => (await folderRows(ALL_ID)) === null && (await rowCurrent(ALL_ID)) === null,
      { timeout: 10_000, interval: 200, timeoutMsg: 'a second click did not close the view' });
  });

  it('folds a view that finds Inbox mail only behind its chevron too', async function () {
    expect(await click(`view-row-${RECEIVED_ID}`)).toBe(true);
    await waitShown([picked.lukeInbox, picked.yodaInbox], [picked.lukeSent], 'the received view never listed its two messages');
    await browser.waitUntil(async () => (await chevron(RECEIVED_ID)) === 'false', { timeout: 30_000, interval: 300, timeoutMsg: 'the received view has no folded chevron' });
    expect(await folderRows(RECEIVED_ID)).toBe(null);
    expect(await rowCurrent(RECEIVED_ID)).toBe('true');
    await waitTitle('E2E folders received - Inbox', 'the received view title did not name the Inbox');
    // The other view, not open, shows none of its folders.
    expect(await folderRows(ALL_ID)).toBe(null);
  });

  it('badges a view with its unread by default, its total or both as set', async function () {
    const accounts = [{ accountId: lukeId, address: LUKE }, { accountId: yodaId, address: YODA }];
    const counted = await rpc('views.counts', { accounts, unread: true });
    expect(counted.ok).toBe(true);
    const { total, unread } = counted.value?.[ALL_ID] || {};
    expect(total).toBe(3);
    const badge = () => browser.execute((id) => {
      const el = document.querySelector(`[data-testid="view-count-${id}"]`);
      return el ? { text: (el.textContent || '').trim(), unreadStyle: el.classList.contains('sidebar-unread-count') } : null;
    }, ALL_ID);
    const waitBadge = (want, why) => browser.waitUntil(async () => JSON.stringify(await badge()) === JSON.stringify(want),
      { timeout: 30_000, interval: 300 }).catch(async () => { throw new Error(`${why}: ${JSON.stringify(await badge())}`); });

    await waitBadge(unread ? { text: String(unread), unreadStyle: true } : null, `unread badge (unread ${unread})`);
    await setSettings({ viewCountMode: 'total' });
    await waitBadge({ text: '3', unreadStyle: false }, 'total badge');
    await setSettings({ viewCountMode: 'both' });
    await waitBadge(unread ? { text: `${unread}/3`, unreadStyle: true } : { text: '3', unreadStyle: false }, 'unread/total badge');
    await setSettings({ viewCountMode: 'unread' });
  });

  it('Inbox only lists the Inbox with no chevron; All folders lists every one with none', async function () {
    await setSettings({ viewFolderMode: 'inbox' });
    expect(await click(`view-row-${ALL_ID}`)).toBe(true);
    await waitShown([picked.lukeInbox, picked.yodaInbox], [picked.lukeSent], 'the view did not open at its Inbox');
    await waitFolders(ALL_ID, ['inbox'], 'Inbox only listed more than the Inbox');
    expect(await chevron(ALL_ID)).toBe(null);

    await setSettings({ viewFolderMode: 'all' });
    await waitFolders(ALL_ID, ['inbox', 'sent'], 'All folders did not list Sent');
    expect(await chevron(ALL_ID)).toBe(null);
    await setSettings({ viewFolderMode: 'fold' });
  });
});
