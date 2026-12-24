// ── loadSubtree workflow — a folder and everything filed under it ──
//
// There is no server primitive for "everything under here". `UID SEARCH ALL`
// is unusable (src-core/src/imap/mod.rs: the whole uid list arrives as one
// untagged line, and ESEARCH mis-parses on some servers), and loadEmails is
// single-mailbox by construction — SELECT, CONDSTORE, uid pagination.
//
// So this fans the existing per-mailbox lister across the branch and merges,
// the way the "all folders" search fan-out already does. activeMailbox stays
// the branch root, a real path; `mailboxScope` is what tells the rest of the
// app that a row's location has to be read off the row (spansMailboxes).

import * as api from '../api';
import { hasValidCredentials } from '../authUtils';
import { mailboxDescendants } from './mailboxTree';
import { vaultKey, rebaseFlags } from '../../stores/slices/unifiedHelpers';

// One read of a folder: what it opens with, and what each scroll to the end adds (loadMoreSubtree).
// A refresh reads as many as the list holds of it, so the list grows by paging and by new mail
// alone, never past what the folder has, and opening another folder lets go of it all.
const HEADERS_PER_FOLDER = 200;
const PAGE_RETRY_MS = 5000;

// A branch load outlives the click that started it: 23 folders is 23 round
// trips, and the reader can switch account in the middle of them.
let _generation = 0;

// The branch on screen, folder by folder: `uids` in the server's order, `more` when it holds older
// mail than those, `validity` its UIDVALIDITY. `retryAt`: a page failed, none is asked before.
let _folders = new Map();
let _retryAt = 0;

const rowsOf = (path, emails) => {
  const at = new Map((_folders.get(path)?.uids || []).map((uid, i) => [uid, i]));
  const place = (e) => at.get(e.uid) ?? at.size;
  return emails.filter(e => e._mailbox === path).sort((a, b) => place(a) - place(b));
};

// The held rows of a folder older than what `result`, its newest rows, reaches: it says nothing of
// them. A held row it should have listed is gone.
function pastTheRead(result, held) {
  const rows = result.emails || [];
  if (!result.hasMore || !rows.length) return [];
  const listed = new Set(rows.map(e => e.uid));
  const last = held.findLastIndex(e => listed.has(e.uid));
  return last < 0 || held[last].uid === rows.at(-1).uid ? held.slice(last + 1) : [];
}

const branchRow = (email, accountId, path, savedEmailIds) => ({
  ...email,
  _accountId: accountId,
  _mailbox: path,
  source: 'server',
  isLocal: savedEmailIds.has(vaultKey(accountId, path, email.uid)),
});
const anyMore = () => [..._folders.values()].some(f => f.more);

const newestFirst = (rows) =>
  [...rows].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

export async function loadSubtree(accountId, rootPath, { limitPerFolder = HEADERS_PER_FOLDER } = {}) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  const set = (patch) => useMailStore.setState(patch);

  const account = get().accounts.find(a => a.id === accountId);
  if (!account || !hasValidCredentials(account)) return;

  // The branch, minus the containers the server refuses to SELECT — their
  // children are still perfectly listable.
  const selectable = new Set((get().mailboxes || []).filter(m => !m.noselect).map(m => m.path));
  const paths = mailboxDescendants(rootPath, get().mailboxes).filter(p => selectable.has(p));

  // A leaf is an ordinary folder, and leaving a stale scope behind would tell
  // every row action to resolve per-row in a list where activeMailbox is the
  // whole truth.
  if (paths.length <= 1) {
    set({ activeMailbox: rootPath, mailboxScope: null });
    return;
  }

  const generation = ++_generation;
  const isStale = () => get().activeAccountId !== accountId || _generation !== generation
    || get().mailboxScope?.root !== rootPath;

  // The branch on screen read again (Refresh, a sync that ended, a move out of it): its rows, the
  // open message and the selection stay, and each folder's rows are replaced as it answers.
  const again = get().activeMailbox === rootPath && get().mailboxScope?.root === rootPath && get().emails.length > 0;
  if (again) set({ mailboxScope: { root: rootPath, paths }, subtreeProgress: { done: 0, total: paths.length } });
  else {
    _folders = new Map();
    _retryAt = 0;
    set({
      activeMailbox: rootPath,
      mailboxScope: { root: rootPath, paths },
      emails: [],
      // The folder before left its vault rows here, and deriveDisplayRows pushes
      // them into the list. A branch load is server-backed, so they would appear
      // under a heading that has nothing to do with them.
      localEmails: [],
      selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(),
      selectedEmailId: null,
      selectedEmail: null,
      selectedThread: null,
      totalEmails: 0,
      loading: true,
      // The folder before may have had more to page in.
      hasMoreEmails: false,
      loadingMore: false,
      subtreeProgress: { done: 0, total: paths.length },
    });
  }

  const fresh = account;

  // The true size of the branch, before a single header is fetched: STATUS is
  // one cheap round trip per folder, and the count a reader wants is the
  // server's, not however many headers this run happened to pull.
  const status = new Map(await Promise.all(paths.map(p =>
    api.checkMailboxStatus(fresh, p).then(s => [p, s]).catch((e) => {
      // Counted as empty, which undercounts the branch: say so.
      console.warn(`[loadSubtree] STATUS ${p}: ${e?.message || e}`);
      return [p, null];
    }))));
  if (isStale()) return;
  set({ totalEmails: [...status.values()].reduce((sum, s) => sum + (s?.exists || 0), 0) });

  const merged = [];
  const seen = new Set();
  const answered = new Set();
  // The list this load last wrote: the base a later commit diffs the live
  // store against, to find a flag the user wrote since.
  let onScreen = get().emails;
  for (const [i, path] of paths.entries()) {
    if (isStale()) return;
    try {
      const held = () => rowsOf(path, get().emails);
      const result = await api.fetchEmails(fresh, path, 1, Math.max(limitPerFolder, held().length));
      if (isStale()) return;
      answered.add(path);
      const savedEmailIds = get().savedEmailIds;
      const validity = status.get(path)?.uidValidity ?? null;
      const was = _folders.get(path)?.validity;
      // Another UIDVALIDITY: the uids held name other mail now.
      const rest = was != null && validity != null && was !== validity ? [] : pastTheRead(result, held());
      const uids = [...(result.emails || []), ...rest].map(e => e.uid);
      _folders.set(path, { uids, validity, more: !!result.hasMore && !(uids.length >= result.total) });
      for (const email of result.emails || []) {
        // A uid names a message only inside its own folder, so the folder is
        // part of the identity here and not a decoration.
        const key = `${path}|${email.uid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(branchRow(email, accountId, path, savedEmailIds));
      }
      merged.push(...rest);
    } catch (error) {
      // 22 readable folders must not be lost to one that is not.
      console.warn(`[loadSubtree] ${path}: ${error.message}`);
    }

    if (isStale()) return;
    // Publish as we go: a 23-folder branch is long enough that a list which
    // fills only at the end reads as a folder that found nothing.
    const rows = newestFirst(merged);
    // `merged` is this load's own fetches, older than anything the user did to
    // the list since the last commit (opening a message marks it read). Lay
    // those flags over the rows, and back into `merged`, which the next folder's
    // commit starts from.
    const rebased = rebaseFlags(onScreen, get().emails, rows, get());
    if (rebased !== rows) {
      const at = new Map(merged.map((row, k) => [row, k]));
      rows.forEach((row, k) => { if (rebased[k] !== row) merged[at.get(row)] = rebased[k]; });
    }
    // The rows on screen of a folder that has not answered yet, or could not.
    const waiting = get().emails.filter(e => !answered.has(e._mailbox) && paths.includes(e._mailbox));
    onScreen = waiting.length ? newestFirst([...rebased, ...waiting]) : rebased;
    set({ emails: onScreen, subtreeProgress: { done: i + 1, total: paths.length } });
    // sortedEmails is recomputed by an explicit call, not derived: writing
    // `emails` and stopping leaves the list painting the folder before.
    get().updateSortedEmails();
  }

  if (isStale()) return;
  set({ loading: false, subtreeProgress: null, hasMoreEmails: anyMore() });
}

/**
 * The next rows of the branch on screen, asked for at the end of the list: one page of the folder
 * whose rows end first (the newest last row). That is where the list as a whole stops being complete.
 */
export async function loadMoreSubtree() {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  const { activeAccountId: accountId, accounts, mailboxScope, loadingMore, subtreeProgress } = get();
  const account = accounts.find(a => a.id === accountId);
  // A read of the whole branch under way (subtreeProgress) says anew what each folder holds.
  if (!account || !mailboxScope || loadingMore || subtreeProgress || Date.now() < _retryAt) return;

  const lastDate = (path) => {
    const last = rowsOf(path, get().emails).at(-1);
    return last ? new Date(last.date || 0).getTime() : Infinity;
  };
  const [path] = mailboxScope.paths.filter(p => _folders.get(p)?.more).map(p => [p, lastDate(p)])
    .sort((a, b) => b[1] - a[1])[0] || [];
  if (!path) { useMailStore.setState({ hasMoreEmails: false }); return; }

  const generation = _generation;
  const left = () => _generation !== generation || get().activeAccountId !== accountId || get().mailboxScope !== mailboxScope;
  useMailStore.setState({ loadingMore: true });
  try {
    // Rows deleted from the list since move the pages up: start at the one that holds the next row.
    for (let page = Math.floor(rowsOf(path, get().emails).length / HEADERS_PER_FOLDER) + 1; ; page++) {
      const result = await api.fetchEmails(account, path, page, HEADERS_PER_FOLDER);
      if (left()) return;
      const live = get();
      const known = new Set(rowsOf(path, live.emails).map(e => e.uid));
      const rows = (result.emails || []).filter(e => !known.has(e.uid));
      const folder = _folders.get(path);
      _folders.set(path, { ...folder, uids: [...folder.uids, ...rows.map(e => e.uid)], more: !!result.hasMore });
      if (!rows.length && result.hasMore) continue;
      useMailStore.setState({
        emails: newestFirst([...live.emails, ...rows.map(e => branchRow(e, accountId, path, live.savedEmailIds))]),
        hasMoreEmails: anyMore(),
      });
      live.updateSortedEmails();
      return;
    }
  } catch (error) {
    // Asked for again by a later scroll. Not at once: the list asks each time this one ends.
    _retryAt = Date.now() + PAGE_RETRY_MS;
    console.warn(`[loadSubtree] more of ${path}: ${error.message}`);
  } finally {
    useMailStore.setState({ loadingMore: false });
  }
}

/**
 * Open a folder the way the sidebar does: a branch if it has folders under it,
 * an ordinary folder otherwise.
 *
 * One decision in one place. It used to live inline in Sidebar.selectFolder,
 * so every other way of opening a folder — chiefly the remembered folder an
 * account restores to — took the plain path and came back as the branch root
 * alone, listing a fraction of what the same click had shown.
 */
export async function openFolder(accountId, path) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  // The store holds ONE folder list: the active account's. At a cold start
  // there is none yet, and mid-switch it still belongs to the account being
  // left — same folder names, different server. Neither can decide this, and
  // neither is worth a fetch to find out: the plain open is the honest answer.
  const mailboxes = (get().activeAccountId === accountId && get().mailboxes) || [];
  // Only folders the server LISTed and will SELECT count. The path clicked may
  // be neither: a parent the tree synthesized because the server named only
  // its leaf (luke's "Project B"), or a \Noselect container. Counting it as
  // one of the branch made a lone real child look like a two-folder branch,
  // loadSubtree then filtered the root away, found one path, and opened
  // nothing — a blank list under a folder that does not exist.
  const real = new Set(mailboxes.filter(m => !m.noselect).map(m => m.path));
  const branch = mailboxDescendants(path, mailboxes).filter(p => real.has(p));

  if (branch.length > 1) return get().loadSubtree(accountId, path);
  // One real folder under it (or the folder itself): open that one.
  return get().activateAccount(accountId, branch[0] ?? path);
}
