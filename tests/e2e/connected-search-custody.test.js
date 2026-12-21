/**
 * E2E: a message you find through search is the same message you left in the
 * folder list, gold and all.
 *
 * Only-Copy Gold is the loudest claim the app makes, and it requires proof:
 * `_origin` / `serverDeleted` / `serverAbsent`, all three of which live in that
 * mailbox's local-index.json. Search built every row from `db.getLocalEmails`,
 * which reads .eml headers and deliberately never opens that file — so a
 * message MailVault had proved was the last copy left rendered gold in its
 * folder and plain grey one query away. Search is exactly where someone looks
 * for a message they are afraid has gone.
 *
 * Two halves, and the second is the one that is easy to miss: even with the
 * proof stamped on, `searchLocalEmails` finished by writing a flat
 * `source: 'local'` over every row, and `describeMessageState` reads
 * `email.source` FIRST — falling back to `custodySource` only when the field is
 * absent. So the constant outranked the proof and nothing changed on screen.
 *
 * Both scopes are exercised because they are different code paths: "this
 * folder" reads one mailbox, "all folders" walks every vault directory and
 * reads each one's index in turn.
 *
 * The ordinary archived message is not decoration. A fix that stamped gold on
 * every vault row would satisfy the first assertion and be far worse than the
 * bug; the grey row is what says the proof is still doing the deciding.
 */

import { waitForApp, reloadApp, waitForEmails, switchToFolder } from './helpers.js';
import { CONFIRM_DIALOG, clickSelectionAction, confirmSelectionDialog } from './selectionBar.js';
import { clearSelection, listRows, toggleRows, showRow, freshSubjects } from './listRows.js';

const LUKE = 'luke@mock.test';

describe('Search results carry their custody proof', function () {
  this.timeout(240000);

  // The message whose server copy this app destroys — proof `we-deleted`.
  let goldSubject = null;
  // Archived and nothing more: still on the server, and must stay grey.
  let plainSubject = null;

  const rowFor = async (subject) => (await listRows()).find((r) => r.subject === subject);



  async function archive(subject) {
    await showRow(subject);
    expect(await toggleRows(subject)).toBe(1);
    expect(await clickSelectionAction('archive')).toBe(true);
    await browser.waitUntil(async () => !!(await rowFor(subject))?.state?.startsWith('archived'), {
      timeout: 60_000, interval: 300,
      timeoutMsg: `"${subject}" never became an archived row`,
    });
    // The bar leaves the row picked, and the next click on it would unpick it.
    await clearSelection();
  }

  /** Archive, then destroy the server copy through the app — leaves `serverDeleted`. */
  async function archiveAndDeleteFromServer(subject) {
    await archive(subject);
    expect(await toggleRows(subject)).toBe(1);
    expect(await clickSelectionAction('deleteServer')).toBe(true);
    await browser.waitUntil(() => browser.execute((sel) =>
      [...document.querySelectorAll(`${sel} button`)].at(-1)?.textContent.trim() === 'Delete from server', CONFIRM_DIALOG), {
      timeout: 15_000, interval: 200, timeoutMsg: 'no confirmation offered "Delete from server"',
    });
    expect(await confirmSelectionDialog()).toBe(true);
    await browser.waitUntil(async () => !!(await rowFor(subject))?.state?.startsWith('local-only'), {
      timeout: 60_000, interval: 500,
      timeoutMsg: `"${subject}" never went gold in the folder list — nothing to search for yet`,
    });
    await clearSelection();
  }

  /**
   * Search the vault only. `location: 'local'` is the half this change touches:
   * it skips the in-memory list and the server, so every rendered row came out
   * of `db.searchLocalEmails` and nothing else can be supplying the verdict.
   */
  const runLocalSearch = (query, folder) => browser.execute((q, f) => {
    const store = window.__SEARCH_STORE__;
    if (!store) return false;
    store.setState({ searchQuery: q });
    store.getState().setSearchFilters({ folder: f, location: 'local' });
    // Started, not awaited: this harness hands an async `execute` callback's
    // Promise back unresolved (it arrives as `{}`), so the settle is waited for
    // against the store below rather than returned from in here.
    store.getState().performSearch();
    return true;
  }, query, folder);

  const searchSettled = () => browser.execute(() => {
    const s = window.__SEARCH_STORE__?.getState?.();
    return !!s && s.searchActive === true && s.isSearching === false;
  });

  const clearSearch = () => browser.execute(() => {
    window.__SEARCH_STORE__?.getState?.().clearSearch?.();
  });

  /** What the row the search produced actually carries, before any rendering. */
  const resultFor = (subject) => browser.execute((want) => {
    const hit = (window.__SEARCH_STORE__?.getState?.().searchResults || [])
      .find((r) => r.subject === want);
    return hit
      ? { source: hit.source ?? null, serverDeleted: hit.serverDeleted === true, isArchived: !!hit.isArchived }
      : null;
  }, subject);

  /** The icon the search RESULT row renders — the claim a person actually sees. */
  async function searchedIcon(query, folder, subject) {
    expect(await runLocalSearch(query, folder)).toBe(true);
    await browser.waitUntil(searchSettled, {
      timeout: 30_000, interval: 200,
      timeoutMsg: `Search (${folder}) for "${query}" never finished`,
    });
    // The results are more rows than the list draws at once.
    await showRow(subject);
    return (await rowFor(subject)).state;
  }

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await switchToFolder(LUKE, 'INBOX');

    // Two messages nothing else in the suite has claimed: neither already in
    // the vault (`saveEmailLocally` fails outright on a message the vault has
    // cached) nor already proven by an earlier spec. Oldest first, the way the
    // other custody specs pick, so the newest fixtures stay free. The gold one
    // leaves the server for good, and connected-search-provenance looks for
    // "Luke message 3" there.
    const fresh = (await freshSubjects(/^Luke message \d+$/)).filter((subject) => subject !== 'Luke message 3');
    expect(fresh.length).toBeGreaterThan(1);
    goldSubject = fresh[fresh.length - 1];
    plainSubject = fresh[fresh.length - 2];

    await archiveAndDeleteFromServer(goldSubject);
    await archive(plainSubject);
  });

  after(async function () {
    try { await clearSearch(); } catch { /* best effort */ }
  });

  it('keeps a proven message gold when it is found in this folder', async function () {
    expect(await searchedIcon(goldSubject, 'current', goldSubject)).toMatch(/^local-only/);

    // The proof itself reached the row, not just a colour that happens to match.
    const hit = await resultFor(goldSubject);
    expect(hit).toBeTruthy();
    expect(hit.serverDeleted).toBe(true);
    // The field `describeMessageState` reads before it falls back to anything —
    // a flat 'local' here is what made the stamp invisible.
    expect(hit.source).toBe('local-only');
  });

  it('keeps it gold across an all-folders search, which walks every vault directory', async function () {
    expect(await searchedIcon(goldSubject, 'all', goldSubject)).toMatch(/^local-only/);
    expect((await resultFor(goldSubject)).source).toBe('local-only');
  });

  it('still finds it gold after a reload — the proof came off disk, not the session', async function () {
    // The stamp lives on the vault's index entry, and the rows search is built
    // from are rebuilt from that file on every read. A verdict that only existed
    // in the session would survive the two searches above and die here, which is
    // the same silence the original bug produced.
    await reloadApp();
    await waitForEmails();
    await switchToFolder(LUKE, 'INBOX');

    expect(await searchedIcon(goldSubject, 'all', goldSubject)).toMatch(/^local-only/);
    expect((await resultFor(goldSubject)).serverDeleted).toBe(true);
  });

  it('leaves an ordinary vault copy grey — the proof is still what decides', async function () {
    const icon = await searchedIcon(plainSubject, 'all', plainSubject);
    expect(icon).toMatch(/^archived/);
    expect(icon).not.toMatch(/^local-only/);

    const hit = await resultFor(plainSubject);
    expect(hit.isArchived).toBe(true);
    expect(hit.serverDeleted).toBe(false);
    expect(hit.source).toBe('local');
  });
});
