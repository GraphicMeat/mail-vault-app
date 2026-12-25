import { refreshDraftProjection, projectDraftRows } from '../draftProjection';
// ── loadUnifiedInbox workflow — unified inbox loading and folder switching ──

import * as db from '../db';
import * as api from '../api';
import { useSettingsStore } from '../../stores/settingsStore';
import { accountsInScope } from '../accountGroups';
import { loadAccountMailboxes } from './accountMailboxes';
import { abortActiveActivation } from './activateAccount';
import { _buildRestoreDescriptor, _resolveMailboxPath, readerClearOnNavigation, rebaseFlags, emailScopeKey, vaultKey } from '../../stores/slices/unifiedHelpers';
import { paintFlags } from '../../stores/messageRows';
import { isVaultRow } from '../../stores/slices/custody';
import { serverUids } from '../../stores/slices/serverUids';
import { getRestoreDescriptor as _getRestore, getAccountCacheMailboxes as _getAccountMailboxes } from '../cacheManager';
import {
  getLoadAbortController, setLoadAbortController, setArchivedGroup, deriveArchivedUnion, uniqueRows,
} from '../../stores/slices/messageListSlice';
import { putUnifiedFolder, getUnifiedFolder, clearUnifiedFolders } from './unifiedFolderCache';


const CHUNK_SIZE = 50;
const rowKey = (e) => `${e._accountId}:${e.uid}`;
const byDateDesc = (a, b) => (b.date ? new Date(b.date).getTime() : 0) - (a.date ? new Date(a.date).getTime() : 0);

// What All Inboxes can draw before any disk read: each visible account's
// restore window (in memory since the prewarm) and, for the account being
// left, the rows already on screen. Newest first, the load's own dedupe key.
// Entering the view paints this at once; the disk reads widen it after.
export function unifiedSeed(state, folder, snapshot = null) {
  const scoped = accountsInScope(state.accounts, { ...useSettingsStore.getState(), group: state.unifiedGroup });
  const seen = new Set();
  const rows = [];
  for (const account of scoped) {
    const path = _resolveMailboxPath(_getAccountMailboxes(account.id) || [], folder);
    const push = (e, mailbox = path) => {
      const key = `${account.id}:${e.uid}`;
      if (!seen.has(key)) { seen.add(key); rows.push({ e, account, mailbox }); }
    };
    for (const e of projectDraftRows(_getRestore(account.id, path, state.viewMode || 'all')?.firstWindow || [], account.id, path)) push(e);
    if (snapshot?.activeAccountId === account.id) for (const e of projectDraftRows(snapshot.emails || [], account.id, path)) push(e, e._mailbox || path);
  }
  // Tag only the rows that make the cut: the snapshot can be the whole
  // window of the account just left.
  return rows.sort((a, b) => byDateDesc(a.e, b.e)).slice(0, CHUNK_SIZE)
    .map(({ e, account, mailbox }) => ({ ...e, _accountEmail: account.email, _accountId: account.id, _mailbox: mailbox }));
}

// The rows on screen while the view opens are not its whole list: the load
// behind them brings the rest and clears this with its last commit.
const opening = (rows) => ({ loaded: rows.length, total: null });

// How many of `rows`, newest first, hold every row of `shown` still among them: a reload puts at
// least these on screen at once, so the list never goes back to its first rows to grow again.
function reach(rows, shown) {
  const keys = new Set(shown.map(rowKey));
  return Math.max(CHUNK_SIZE, rows.findLastIndex(e => keys.has(rowKey(e))) + 1);
}

// When the rows on screen of an account's folder were last read: `<account> <folder>` -> ms.
const _readAt = new Map();
// A row written as the last read ran may not be in it.
const WRITE_SKEW_MS = 5000;

// `held`: an account's rows on screen that `read`, the newest rows of its cache, does not have.
// Mail that is gone, unless the read failed or the cache holds more than it brought: then its
// list of uids says which are, and only the rows written since the last read are read again (a
// list can hold a whole mailbox, and every new mail comes through here). What cannot be read
// stays, and `whole` is false. `asRead`: uids whose row is as its own account's list had it, to read
// again only when written since.
async function stillCached(accountId, mailbox, read, held, asRead) {
  if (!read?.emails) return { rows: held, whole: false };
  if (!held.length || !(read.totalCached > read.emails.length)) return { rows: [], whole: true };
  const readAt = _readAt.get(`${accountId} ${mailbox}`);
  const listed = await db.listCachedUids(accountId, mailbox, readAt === undefined ? null : readAt - WRITE_SKEW_MS);
  if (!listed) return { rows: held, whole: false };
  const there = new Set(listed.uids);
  const rows = held.filter(e => there.has(e.uid));
  const changed = new Set(listed.changed);
  const stale = rows.map(e => e.uid).filter(uid => (readAt === undefined ? !asRead.has(uid) : changed.has(uid)));
  const fresh = new Map((stale.length ? await db.getEmailHeadersByUids(accountId, mailbox, stale) : []).map(e => [e.uid, e]));
  return { rows: rows.map(e => fresh.get(e.uid) ?? e), whole: fresh.size === stale.length };
}

// An inbox no check has fetched yet has no cache at all: its mail is on the way, so an empty list
// says loading, never "no mail". `<account> <folder>` -> when that was first seen (ms).
const _missingSince = new Map();
// A check that never comes (none at launch, a daemon that is gone) must not keep the list loading.
const FIRST_CHECK_MS = 30_000;
const FIRST_CHECK_POLL_MS = 1000;

function awaitsFirstCheck(state, { accountId, path }) {
  if (navigator.onLine === false || state.failingAccounts?.[accountId]) return false;
  const key = `${accountId} ${path}`;
  if (!_missingSince.has(key)) _missingSince.set(key, Date.now());
  return Date.now() - _missingSince.get(key) < FIRST_CHECK_MS;
}

// A check that found nothing, or failed, reports no change that would load the list again. So look
// for the caches waited for, and load once one is there or no longer waited for.
async function watchFirstCheck(pending, folder, get, left) {
  for (;;) {
    await new Promise(r => setTimeout(r, FIRST_CHECK_POLL_MS));
    if (left()) return;
    const ended = await Promise.all(pending.map(async at =>
      !awaitsFirstCheck(get(), at) || !!(await db.getEmailHeadersPartial(at.accountId, at.path, 1).catch(() => null))));
    if (left()) return;
    if (ended.some(Boolean)) { await get().loadUnifiedInbox(null, folder); return; }
  }
}

// `set` with the keys of `rows`, itself when it holds them all.
const withVaultKeys = (set, rows) => {
  const missing = rows.map(e => vaultKey(e._accountId, e._mailbox, e.uid)).filter(key => !set?.has(key));
  return missing.length ? new Set([...(set || []), ...missing]) : set;
};

// The vault's half of a seed's store write. A restore window is the list as drawn, mail only the
// vault holds included: painted into `emails`, such a mail read as a server row, hid the vault's
// own row and lost its "only copy" mark. The list draws a vault row only while the vault sets
// name it, and they still are those of the view being left. The load's last step reads every
// account's own.
function paintVault(seed, state) {
  return {
    localEmails: seed.filter(isVaultRow),
    savedEmailIds: withVaultKeys(state.savedEmailIds, seed.filter(e => e.isLocal)),
    archivedEmailIds: withVaultKeys(state.archivedEmailIds, seed.filter(e => e.isArchived)),
  };
}

// The seed's store write.
function paintSeed(seed, state) {
  const rows = seed.filter(e => !isVaultRow(e));
  return {
    ...paintVault(seed, state),
    emails: rows,
    serverUids: serverUids(new Set(rows.map(e => e.uid)), { complete: false }),
    totalEmails: rows.length,
    loadingProgress: opening(rows),
    _sortedEmailsFingerprint: '',
  };
}

// The skeleton shows while the derived list is empty, not the raw rows: the
// Vault view draws from localEmails, which only the load's last step fills,
// and an empty list with loading off reads "no mail".
function settleLoading(get, useMailStore) {
  get().updateSortedEmails();
  useMailStore.setState({ loading: get().sortedEmails.length === 0 });
}


// ── setUnifiedInbox workflow ──

export async function setUnifiedInbox(enabled, group = null, membershipChanged = false) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  if (enabled) {
    if (get().unifiedGroup !== group || membershipChanged) clearUnifiedFolders();
    const { activeAccountId, activeMailbox, emails: currentEmails } = get();
    const preUnifiedSnapshot = (activeMailbox === 'INBOX') ? { activeAccountId, emails: currentEmails } : null;

    if (activeAccountId && activeMailbox && activeMailbox !== 'UNIFIED') {
      const { saveRestoreDescriptor: _saveRestore } = await import('../cacheManager');
      _saveRestore(_buildRestoreDescriptor(get()));
    }

    abortActiveActivation();
    const entering = { ...get(), unifiedGroup: group };
    useMailStore.setState({
      unifiedInbox: true,
      unifiedGroup: group,
      unifiedFolder: 'INBOX',
      activeMailbox: 'UNIFIED',
      selectedEmailId: null,
      selectedEmail: null,
      selectedEmailSource: null,
      selectedThread: null,
      followReply: null,
      selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(),
      ...paintSeed(unifiedSeed(entering, 'INBOX', preUnifiedSnapshot), entering),
    });
    settleLoading(get, useMailStore);
    get().loadUnifiedInbox(preUnifiedSnapshot, 'INBOX');
  } else {
    const _loadAbortController = getLoadAbortController();
    if (_loadAbortController) _loadAbortController.abort();
    clearUnifiedFolders();
    useMailStore.setState({ unifiedInbox: false, unifiedGroup: null, unifiedFolder: 'INBOX', followReply: null, loadingProgress: null });
  }
}


// ── switchUnifiedFolder workflow ──

export async function switchUnifiedFolder(mailbox) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const { unifiedInbox } = get();
  if (!unifiedInbox) return;

  const cached = getUnifiedFolder(mailbox);
  if (cached && (Date.now() - cached.timestamp < 5 * 60 * 1000)) {
    const allServerUids = new Set(cached.emails.map(e => e.uid));
    useMailStore.setState({
      unifiedFolder: mailbox,
      // The cache holds the server's rows; the vault's come from the accounts' windows.
      ...paintVault(unifiedSeed(get(), mailbox), get()),
      emails: cached.emails,
      // Cross-account, cache-derived — never a live server enumeration. Must
      // not inherit a stale `true` from the single-account view left behind.
      serverUids: serverUids(allServerUids, { complete: false }),
      totalEmails: cached.emails.length,
      loadingProgress: null,
      _sortedEmailsFingerprint: '',
      selectedEmailId: null,
      selectedEmail: null,
      selectedEmailSource: null,
      selectedThread: null,
      followReply: null,
      selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(),
      loading: false,
    });
    get().updateSortedEmails();
    get().loadUnifiedInbox(null, mailbox);
    return;
  }

  useMailStore.setState({
    unifiedFolder: mailbox,
    selectedEmailId: null,
    selectedEmail: null,
    selectedEmailSource: null,
    selectedThread: null,
    followReply: null,
    selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(),
    ...paintSeed(unifiedSeed(get(), mailbox), get()),
  });
  settleLoading(get, useMailStore);
  get().loadUnifiedInbox(null, mailbox);
}


// ── loadUnifiedInbox workflow ──

// The pipelines behind this view list every account but the active one, whose list comes from
// opening it. After a launch into All Inboxes nobody has, so ask its server when none was saved.
async function listFirstAccount(accountId, useMailStore) {
  await loadAccountMailboxes(accountId, { ask: true });
  useMailStore.setState(state => {
    const list = state.accountMailboxes?.[accountId];
    return list?.length && state.activeAccountId === accountId && !state.mailboxes?.length ? { mailboxes: list } : state;
  });
}

export async function loadUnifiedInbox(preUnifiedSnapshot = null, mailbox = null) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const { accounts, unifiedInbox, unifiedFolder, unifiedGroup } = get();
  const targetFolder = mailbox || unifiedFolder || 'INBOX';
  const scoped = accountsInScope(accounts, { ...useSettingsStore.getState(), group: unifiedGroup });

  let _loadAbortController = getLoadAbortController();
  if (_loadAbortController) _loadAbortController.abort();
  _loadAbortController = new AbortController();
  setLoadAbortController(_loadAbortController);
  const signal = _loadAbortController.signal;
  // The view moved on: the load behind the new one stops this one, but only a moment later.
  const left = () => {
    const now = get();
    return signal.aborted || now.unifiedInbox !== unifiedInbox || now.unifiedFolder !== unifiedFolder || now.unifiedGroup !== unifiedGroup;
  };
  const draftFrame = await refreshDraftProjection();
  if (left()) return;

  // The rows on screen as this load begins: the base every commit below merges
  // local flag writes against, advanced to what each commit puts in the store.
  // The rows read from disk (and the seed's own restore window) predate any
  // flag the user writes while the load runs, and each commit would put the
  // old state back.
  let onScreen = get().emails;
  const startedAt = Date.now();
  const readWhole = [];
  // Wider than its opening window as the load begins.
  const wide = onScreen.length > CHUNK_SIZE;
  // Not a refresh of a list that is whole already: that one stays whole.
  const isOpening = !onScreen.length || !!get().loadingProgress;

  const mailboxesByAccount = new Map();
  await Promise.all(
    scoped.map(async (account) => {
      const cachedMailboxes = _getAccountMailboxes(account.id);
      if (cachedMailboxes?.length) {
        mailboxesByAccount.set(account.id, cachedMailboxes);
      } else {
        const diskMailboxes = await db.getCachedMailboxes(account.id);
        mailboxesByAccount.set(account.id, diskMailboxes || []);
      }
    })
  );

  if (left()) return;

  // A launch opens this view without opening an account, so nothing else reads the lists that Move
  // and Spam take their folders from.
  const { activeAccountId, mailboxes: held } = get();
  const saved = mailboxesByAccount.get(activeAccountId);
  if (!held?.length && saved?.length) useMailStore.setState({ mailboxes: saved });
  else if (!held?.length && activeAccountId) void listFirstAccount(activeAccountId, useMailStore);
  for (const { id } of scoped) if (id !== activeAccountId) void loadAccountMailboxes(id);

  const allEmails = [];
  // Two sources feed this list and they overlap: the disk headers, and the messages
  // still being sent in an account's restore window or the list of the account just
  // left, which no cache of the server's rows holds. Undeduped, every row both
  // held arrived twice — a doubled list, doubled counters, and two identical
  // copies of every message inside the threads built from it. UID alone is not
  // a key across accounts; account + uid is, within one folder.
  const seenKeys = new Set();
  const pushUnique = (email) => {
    const key = rowKey(email);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    allEmails.push(email);
  };
  // The vault rows of the restore windows: what is left to show when the vault cannot be read.
  const windowVaultRows = [];
  const diskFetchPromises = [];
  const resolvedPathsByAccount = new Map();
  // Each account's disk read paints as it lands instead of the list waiting
  // for the slowest one. Only while the view still shows its opening window:
  // a refresh of a list already widened past it is left alone until the end.
  const diskSoFar = [];
  // The accounts whose read says which of their rows on screen are still there.
  const answered = new Set();
  const missing = [];
  let paintQueued = false;
  let settled = false;
  const paintSoFar = () => {
    if (paintQueued) return;
    paintQueued = true;
    setTimeout(() => {
      paintQueued = false;
      const live = get();
      if (settled || left() || live.activeMailbox !== 'UNIFIED' || wide) return;
      const seen = new Set();
      // The seed on screen stays (it holds the rows of the account just left).
      const waiting = live.emails.filter(e => !answered.has(e._accountId));
      const rows = [...allEmails, ...diskSoFar.flat(), ...waiting].filter(e => {
        const key = rowKey(e);
        return !seen.has(key) && seen.add(key);
      }).sort(byDateDesc);
      rows.length = Math.min(rows.length, reach(rows, live.emails));
      const merged = onScreen = rebaseFlags(onScreen, live.emails, rows, live);
      useMailStore.setState({
        emails: merged,
        serverUids: serverUids(new Set(merged.map(e => e.uid)), { complete: false }),
        totalEmails: Math.max(merged.length, live.totalEmails || 0),
        loadingProgress: isOpening ? opening(merged) : null,
        _sortedEmailsFingerprint: '',
      });
      settleLoading(get, useMailStore);
    }, 0);
  };

  for (const account of scoped) {

    const resolvedPath = _resolveMailboxPath(mailboxesByAccount.get(account.id) || [], targetFolder);
    resolvedPathsByAccount.set(account.id, resolvedPath);

    const restored = _getRestore(account.id, resolvedPath, get().viewMode || 'all');
    // The list of the account just left is as old as its last read: the cache answers for its rows
    // as for those on screen, which its first ones are by now.
    const before = preUnifiedSnapshot?.activeAccountId === account.id ? preUnifiedSnapshot.emails : [];
    // A window is a copy from when its account was last open, and mail may be gone since: the cache
    // answers for the server's rows in it, the vault's own read for the vault's.
    for (const e of [...(restored?.firstWindow || []), ...before]) {
      const email = { ...e, _accountEmail: account.email, _accountId: account.id, _mailbox: resolvedPath };
      if (isVaultRow(e)) windowVaultRows.push(email);
      else if (e._optimistic) pushUnique(email);
    }
    const slot = diskFetchPromises.length;
    diskFetchPromises.push(
      db.getEmailHeadersPartial(account.id, resolvedPath, 500).catch(() => null).then(async read => {
        const found = new Set(read?.emails?.map(e => e.uid));
        const onList = get().emails.filter(e => e._accountId === account.id && e._mailbox === resolvedPath && !found.has(e.uid));
        const listed = new Set(onList.map(e => e.uid));
        const held = [...onList, ...before.filter(e => !found.has(e.uid) && !listed.has(e.uid))];
        const { rows: kept, whole } = await stillCached(account.id, resolvedPath, read, held, new Set(before.map(e => e.uid))).catch(() => ({ rows: held, whole: false }));
        if (whole) readWhole.push(`${account.id} ${resolvedPath}`);
        if (read) _missingSince.delete(`${account.id} ${resolvedPath}`);
        else if (targetFolder === 'INBOX' && !kept.length) missing.push({ accountId: account.id, path: resolvedPath });
        return [...(read?.emails || []), ...kept]
          .map(email => ({ ...email, _accountEmail: account.email, _accountId: account.id, _mailbox: resolvedPath }));
      }).then(rows => {
        diskSoFar[slot] = rows;
        answered.add(account.id);
        if (rows.length) paintSoFar();
        return rows;
      })
    );
  }

  if (diskFetchPromises.length > 0) {
    const diskResults = await Promise.all(diskFetchPromises);
    settled = true;
    for (const emails of diskResults) {
      for (const email of emails) pushUnique(email);
    }
  }

  if (left()) return;

  allEmails.sort(byDateDesc);

  putUnifiedFolder(targetFolder, allEmails);

  // The first `n` rows of allEmails with any flag written since the last commit
  // merged in, and written back into allEmails so the next, longer prefix (and
  // the folder cache, which holds this array) starts from them.
  const commitPrefix = (n) => {
    const rows = allEmails.slice(0, n);
    const merged = rebaseFlags(onScreen, get().emails, rows, get());
    if (merged !== rows) for (let i = 0; i < merged.length; i++) allEmails[i] = merged[i];
    onScreen = merged;
    return merged;
  };

  const total = allEmails.length;
  // What the list showed before this reload replaced it: the flags the reload
  // changed are the ones the OTHER containers (the reader, the open thread, the
  // body cache, a search hit) have not heard of.
  const shownBefore = get().emails;
  const first = reach(allEmails, shownBefore);
  const pending = missing.filter(at => awaitsFirstCheck(get(), at));
  const firstBatch = commitPrefix(first);

  const allServerUids = new Set();
  for (const e of firstBatch) allServerUids.add(e.uid);

  // Refresh in All Inboxes lands here too, and closing the open message on a
  // plain reload of the view already on screen is not something the user
  // asked for. The paths that really move into (or across) this view —
  // setUnifiedInbox, switchUnifiedFolder — clear the reader themselves before
  // they call this, so nothing is lost by leaving it alone here.
  const reader = readerClearOnNavigation(useMailStore.getState(), useMailStore.getState().activeAccountId, 'UNIFIED');
  useMailStore.setState({
    emails: firstBatch,
    // firstBatch is a rendered chunk of a cross-account cache merge, never a
    // server enumeration — see the same note on the progressive chunk below.
    serverUids: serverUids(allServerUids, { complete: false }),
    _sortedEmailsFingerprint: '',
    activeMailbox: 'UNIFIED',
    totalEmails: total,
    ...reader,
    _graphCursor: null,
    hasMoreEmails: false,
    currentPage: 1,
    loading: total === 0 && pending.length > 0,
    firstCheckPending: pending.length > 0,
    loadingProgress: total > first ? { loaded: first, total } : null,
  });
  get().updateSortedEmails();
  if (pending.length) void watchFirstCheck(pending, targetFolder, get, left);

  // Each visible account's Sent, threaded into its INBOX conversations the way
  // one account's INBOX does. From the cache: the pipelines fetch from the
  // servers, and this runs on every refresh. Not for the unified Sent and
  // Drafts views, which are the outgoing mail themselves.
  if (targetFolder === 'INBOX') {
    for (const account of scoped) {
      Promise.resolve(get().loadSentHeaders(account.id, { cacheOnly: true }))
        .catch(e => console.warn('[loadUnifiedInbox] Sent headers failed:', account.id, e?.message));
    }
  }

  if (total > first) {
    let offset = first;
    while (offset < total) {
      if (left()) break;
      await new Promise(r => setTimeout(r, 0));

      offset += CHUNK_SIZE;
      if (left()) break;
      const chunk = commitPrefix(Math.min(offset, total));
      const chunkServerUids = new Set();
      for (const e of chunk) chunkServerUids.add(e.uid);

      useMailStore.setState({
        emails: chunk,
        // Still widening toward allEmails, but allEmails is itself a
        // cross-account cache/local merge, not a server enumeration — this
        // never earns `true`, not even on the final chunk.
        serverUids: serverUids(chunkServerUids, { complete: false }),
        totalEmails: total,
        _sortedEmailsFingerprint: '',
        loadingProgress: { loaded: Math.min(offset, total), total },
      });
      get().updateSortedEmails();
    }
    if (!left()) useMailStore.setState({ loadingProgress: null });
  }

  if (left()) return;
  for (const key of readWhole) _readAt.set(key, startedAt);

  // Same tick as the last commit: `allEmails` now holds every row with the
  // local writes of the whole load folded in (commitPrefix), so it cannot put an
  // older flag over a container a writer patched meanwhile.
  const stateNow = get();
  const flagsBefore = new Map();
  for (const row of shownBefore) {
    const key = emailScopeKey(row, stateNow);
    if (key !== null) flagsBefore.set(key, row.flags || []);
  }
  const flagsMoved = allEmails.filter((row) => {
    const was = flagsBefore.get(emailScopeKey(row, stateNow));
    const now = row.flags || [];
    return was && (was.length !== now.length || now.some(f => !was.includes(f)));
  });
  if (flagsMoved.length) paintFlags(flagsMoved);

  const allLocalEmails = [];
  const allSavedIds = new Set();
  // Accounts whose vault read came back unknown keep what the store holds.
  let savedUnknown = false;
  const localsUnknown = [];
  // Every viewed account contributes one pair, resolved the same way
  // resolvedPathsByAccount already was above. A pair with no cached group
  // entry just contributes nothing to the derived union (see
  // messageListSlice's deriveArchivedUnion).
  const viewPairs = scoped
    .map(a => [a.id, resolvedPathsByAccount.get(a.id) || targetFolder]);
  const localPromises = scoped
    .map(async (account) => {
      try {
        const localFolder = resolvedPathsByAccount.get(account.id) || targetFolder;
        const vault = await db.getVaultUidSets(account.id, localFolder, draftFrame);
        let locals = await db.readLocalEmailIndex(account.id, localFolder, draftFrame);
        if (!locals) locals = await db.getLocalEmails(account.id, localFolder, draftFrame);
        if (vault) for (const uid of vault.saved) allSavedIds.add(vaultKey(account.id, localFolder, uid));
        else savedUnknown = true;
        // I-5: a null (unknown) read keeps this group's own last-known ids
        // (setArchivedGroup skips a null write) instead of the whole unified
        // pass losing this one account.
        setArchivedGroup(account.id, localFolder, vault?.archived ?? null);
        // Unknown rows: skip this account's merge, keep its rows on screen.
        if (!locals) { localsUnknown.push([account.id, localFolder]); return; }
        for (const e of projectDraftRows(locals, account.id, localFolder, draftFrame)) {
          allLocalEmails.push({ ...e, _accountEmail: account.email, _accountId: account.id, _mailbox: localFolder });
        }
      } catch {}
    });
  await Promise.all(localPromises);

  if (left()) return;
  const live = get();
  const archivedEmailIds = deriveArchivedUnion(live.archivedEmailIds, viewPairs);
  const kept = uniqueRows([...(live.localEmails || []), ...windowVaultRows], rowKey)
    .filter(e => localsUnknown.some(([a, m]) => e._accountId === a && e._mailbox === m));
  useMailStore.setState({
    localEmails: [...allLocalEmails, ...kept],
    savedEmailIds: savedUnknown ? new Set([...(live.savedEmailIds || []), ...allSavedIds]) : allSavedIds,
    archivedEmailIds,
  });
  get().updateSortedEmails();
  // The vault's own mail shows while the first check is still waited for.
  if (total === 0 && pending.length && get().sortedEmails.length) useMailStore.setState({ loading: false });
}
