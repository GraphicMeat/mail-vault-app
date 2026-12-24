import { refreshDraftProjection, projectDraftRows, projectDraftUids, projectDraftKeyedUids } from '../draftProjection';
// ── activateAccount workflow — orchestrates account/mailbox activation ──

import * as db from '../db';
import * as api from '../api';
import { useSettingsStore } from '../../stores/settingsStore';
import { useConnectivityStore } from '../../stores/connectivityStore';
import { recountInbox } from '../../stores/unreadCounts';
import { resolveServerAccount, hasValidCredentials } from '../authUtils';
import { oauthErrorState } from '../oauthErrors';
import { buildThreads } from '../../utils/emailParser';
import { describeConnectionError } from '../../utils/connectionError';
import { UidMap } from '../UidMap';
import { getDaemonHealth } from '../transport';
import { syncNow, waitForSync, toSyncAccount } from '../syncService';
import { mailboxIsUnchanged, markVerified } from '../syncProbe';
import { proveServerUidsIfUnproven, loadLocalFolder } from './loadEmails';
import {
  recall as memoRecall, remember as memoRemember, peek as memoPeek, trim as memoTrim,
  adopt as memoAdopt, clearOnScreen as memoClearOnScreen, recallOnScreen as memoRecallOnScreen,
  isOnScreen as memoIsOnScreen,
} from '../headerMemo';
import { stampIndexPreviews } from '../indexSnippet';
import { checkRestoreNeeded } from '../restoreDetection';
import { isGraphAccount, graphFoldersToMailboxes, graphMessageToEmail } from '../graphConfig';
import { graphCursorAfter } from '../graphCursor';
import { saveRestoreDescriptor as _saveRestore, getRestoreDescriptor as _getRestore, listGraphMessages as _listGraphMessages, getGraphMessageId, restoreGraphIdMap as _restoreGraphIdMap } from '../cacheManager';
import { createPerfTrace } from '../../utils/perfTrace';
import { countMailboxes, isMailboxTreeComplete, pickMailboxList, INBOX_PLACEHOLDER, retryOnce, isLocalMailbox } from './mailboxTree';
import { loadLocalFolders } from './folderOps';
import { openFolder } from './loadSubtree';
import { readArchivedRows } from './readArchivedRows';
import { adoptGraphFolderKeys, adoptGraphFolderKeysFromListing } from './adoptGraphFolderKeys';
import { takeForcedMailboxRefetch } from './helpers/mailboxRefetch';
import { refreshFolderStatus } from './folderStatus';
import { refreshFolderActivity } from './folderActivity';
import { _buildRestoreDescriptor, _resolveUnifiedContext, _selKey, _parseSelKey, readerClearOnNavigation, rebaseFlags, vaultKey, vaultKeys, vaultUids } from '../../stores/slices/unifiedHelpers';
import { serverVerifiedPatch, shortWindowPatch } from '../../stores/slices/syncSlice';
import { isVaultRow } from '../../stores/slices/custody';
import { serverUids, NO_SERVER_UIDS } from '../../stores/slices/serverUids';
import {
  _resetNetworkRetry, _scheduleNetworkRetry,
  getLoadAbortController, setLoadAbortController,
  getLoadMoreTimer, setLoadMoreTimer,
  setLoadEmailsRetried, invalidateChatAndThreadCaches, bumpFlagChangeCounter,
  setArchivedGroup,
} from '../../stores/slices/messageListSlice';
import { t } from '../../i18n/index.js';
import { prunePinsToServerList } from './pinnedFolders';

// ── AbortController for activateAccount — cancels previous activation on rapid switch ──
let _activeController = null;
// Smart folder mode only: the newest message date per folder, asked after the STATUS sweep.
function refreshActivityForSmart(accountId, mailboxes) {
  if (useSettingsStore.getState().sidebarFolders !== 'smart') return;
  refreshFolderActivity(accountId, mailboxes).catch(() => {});
}

export function abortActiveActivation() { _activeController?.abort('unified-switch'); }

const MAILBOX_CACHE_FRESH_MS = 10 * 60 * 1000;
const MAILBOX_PREFETCH_LIMIT = 2;

function isMailboxCacheFresh(fetchedAt) {
  return !!fetchedAt && (Date.now() - fetchedAt) < MAILBOX_CACHE_FRESH_MS;
}

function shouldUseFreshMailboxCache(entry) {
  return isMailboxCacheFresh(entry?.fetchedAt) && isMailboxTreeComplete(entry?.mailboxes)
    // A Graph list cached before folders carried a count: however young, it
    // cannot say how long the folder is, and the list would read as one page.
    && !entry.mailboxes.some(m => m._graphFolderId && m._graphTotal == null);
}

async function fetchAccountMailboxes(account) {
  // Activation hands us the accounts.json copy, which never carries a
  // password (regression 71779b49): resolve credentials first, the way
  // loadServerEmails already does. An OAuth2 token is the daemon's to send.
  const resolved = await resolveServerAccount(account.id, account);
  const freshAccount = resolved.ok ? resolved.account : account;
  if (isGraphAccount(freshAccount)) {
    const graphFolders = await api.graphListFolders(freshAccount);
    await adoptGraphFolderKeysFromListing(freshAccount, graphFolders);
    return graphFoldersToMailboxes(graphFolders);
  }
  return api.fetchMailboxes(freshAccount);
}

/**
 * The server half of loadMailboxes: the folder list the account's server (or the
 * stored copy, when the daemon finds it fresh) amounts to, as
 * `{ mailboxes, suspectEmpty, fetchedAt?, stored }`, or null when the stored list
 * stands (fresh, so the server was not asked) or no list arrived.
 *
 * IMAP and JMAP accounts: the daemon (`mailboxes.load`) decides cache or server,
 * retries a failed listing once, rejects an empty answer over a real list and
 * stores what it keeps. Graph accounts stay here: their listing is converted with
 * the UI's folder labels and its folder keys adopted in the app, so the app asks
 * Graph itself, with the same freshness, retry and empty-list rules.
 */
async function listFromServer(account, cachedEntry, force, signal) {
  // A fresh stored list that nothing forced a refetch of stands: no IPC, no
  // credential read, exactly as before the daemon took the listing.
  if (!force && shouldUseFreshMailboxCache(cachedEntry)) return null;
  if (isGraphAccount(account)) {
    // One retry: fetchAccountMailboxes resolves credentials up front, so this
    // now only guards a transient failure (network blip, timeout), not
    // the password race it used to paper over.
    const mailboxes = await retryOnce(() => fetchAccountMailboxes(account), { isAborted: () => signal.aborted });
    if (!mailboxes) return null;
    return { mailboxes, suspectEmpty: isSuspiciousEmptyMailboxResult(mailboxes, cachedEntry), stored: false };
  }
  // Activation hands us the accounts.json copy, which never carries a
  // password (regression 71779b49): resolve credentials first, the way
  // fetchAccountMailboxes does. An OAuth2 token is the daemon's to send.
  // Only the stale or forced paths get here, so the credentials are always
  // resolved. If the daemon finds the stored list fresh after all (a race with
  // another writer) it answers `source: 'cache'` and the stored list stands.
  const resolved = await resolveServerAccount(account.id, account);
  const answer = await api.loadMailboxes(resolved.ok ? resolved.account : account, { force });
  if (answer?.source === 'cache' || !Array.isArray(answer?.mailboxes)) return null;
  return { mailboxes: answer.mailboxes, suspectEmpty: !!answer.suspectEmpty, fetchedAt: answer.fetchedAt, stored: true };
}

/**
 * loadMailboxes — two-stream folder loading for activateAccount.
 */
async function loadMailboxes(accountId, account, requestedMailbox, signal, useMailStoreRef, { isBackgroundRefresh = false } = {}) {
  // The account's vault-only folders (kept out of `mailboxes`, see
  // localFolders). Read on every activation, but awaited only below, when the
  // requested folder is not a server folder the cache knows: the one case the
  // INBOX fallback has to ask about. A click on a server folder never waits
  // on the listing (a marker read per folder, on what may be a slow drive).
  const localRead = loadLocalFolders(accountId);
  const cachedEntry = await db.getCachedMailboxEntry(accountId).catch(() => null);
  if (signal.aborted) return null;
  const isLocal = (path) => isLocalMailbox(useMailStoreRef.getState().localFolders, accountId, path);

  let localMailboxes = cachedEntry?.mailboxes;
  if (!localMailboxes || localMailboxes.length === 0) {
    if (cachedEntry?.lastKnownGoodMailboxes?.length > 0) {
      console.warn('[loadMailboxes] Current mailbox cache empty, using last-known-good for', accountId);
      localMailboxes = cachedEntry.lastKnownGoodMailboxes;
    } else {
      localMailboxes = INBOX_PLACEHOLDER;
    }
  }

  if (!isBackgroundRefresh) {
    useMailStoreRef.setState({
      mailboxes: localMailboxes,
      mailboxesFetchedAt: cachedEntry?.fetchedAt ?? null,
    });
  }

  let effectiveMailbox = requestedMailbox;
  const allPaths = new Set();
  const collectPaths = (mboxes) => {
    for (const m of mboxes) {
      allPaths.add(m.path);
      if (m.children?.length) collectPaths(m.children);
    }
  };
  collectPaths(localMailboxes);

  if (effectiveMailbox !== 'INBOX' && !allPaths.has(effectiveMailbox)) {
    await localRead;
    if (signal.aborted) return null;
  }
  if (effectiveMailbox !== 'INBOX' && !allPaths.has(effectiveMailbox) && !isLocal(effectiveMailbox)) {
    console.warn(`[loadMailboxes] Mailbox "${effectiveMailbox}" not found in cache, falling back to INBOX`);
    effectiveMailbox = 'INBOX';
    if (!isBackgroundRefresh) {
      useMailStoreRef.setState({ activeMailbox: 'INBOX', mailboxScope: null });
      useSettingsStore.getState().setLastMailbox(accountId, 'INBOX');
    }
  }

  // One-shot flag from Refresh: consumed on every load, whether or not it ends
  // up mattering, exactly as before.
  const force = takeForcedMailboxRefetch(accountId);
  const serverMailboxesPromise = listFromServer(account, cachedEntry, force, signal)
    .then(listing => {
      if (!listing) return null;
      const freshMailboxes = listing.mailboxes;
      if (signal.aborted) return null;
      if (useMailStoreRef.getState().activeAccountId !== accountId) return null;

      if (listing.suspectEmpty) {
        console.warn(
          '[loadMailboxes] Server returned [] mailboxes for %s but prior cache had %d — rejecting as suspicious',
          account.email,
          cachedEntry ? countMailboxes(cachedEntry.lastKnownGoodMailboxes || cachedEntry.mailboxes) : 0
        );
        useMailStoreRef.setState({
          suspectEmptyServerData: {
            accountId,
            type: 'mailboxes',
            message: t('svc.activateAccount.serverReturnedEmptyFolderList'),
            timestamp: Date.now(),
          },
        });
        return null;
      }

      const currentSuspect = useMailStoreRef.getState().suspectEmptyServerData;
      if (currentSuspect?.accountId === accountId && currentSuspect?.type === 'mailboxes') {
        useMailStoreRef.setState({ suspectEmptyServerData: null });
      }

      // The daemon stamps the list it stores; a list the app fetched itself is stamped now.
      const fetchedAt = listing.fetchedAt ?? Date.now();
      const currentMailboxes = useMailStoreRef.getState().mailboxes;
      const changed = _mailboxesChanged(currentMailboxes, freshMailboxes);

      if (changed) {
        const freshPaths = new Set();
        const collect = (mboxes) => { for (const m of mboxes) { freshPaths.add(m.path); if (m.children?.length) collect(m.children); } };
        collect(freshMailboxes);

        const updates = {
          mailboxes: freshMailboxes,
          mailboxesFetchedAt: fetchedAt,
        };

        const currentActive = useMailStoreRef.getState().activeMailbox;
        // Page one may have been counted before this listing landed. Only
        // while the folder still pages: past the last page the rows are the count.
        const { hasMoreEmails, mailboxScope, emails } = useMailStoreRef.getState();
        const folderTotal = freshMailboxes.find(m => m.path === currentActive)?._graphTotal;
        if (folderTotal != null && hasMoreEmails && !mailboxScope) {
          updates.totalEmails = Math.max(emails.filter(e => e.source !== 'local').length, folderTotal);
        }
        if (currentActive !== 'INBOX' && currentActive !== 'UNIFIED' && !freshPaths.has(currentActive) && !isLocal(currentActive)) {
          console.warn(`[loadMailboxes] Active mailbox "${currentActive}" not found on server, switching to INBOX`);
          updates.activeMailbox = 'INBOX';
          useSettingsStore.getState().setLastMailbox(accountId, 'INBOX');
        }

        useMailStoreRef.setState(updates);
      } else {
        useMailStoreRef.setState({ mailboxesFetchedAt: fetchedAt });
      }

      // The one place this list is known to be this account's: a renamed or deleted folder loses its pin.
      prunePinsToServerList(accountId, freshMailboxes);

      // The daemon has stored the list it fetched; only the app's own Graph listing is stored here.
      if (!listing.stored) db.saveMailboxes(accountId, freshMailboxes);

      const existing = _getRestore(accountId, useMailStoreRef.getState().activeMailbox, useMailStoreRef.getState().viewMode || 'all');
      if (existing) {
        _saveRestore({ ...existing, mailboxes: freshMailboxes, mailboxesFetchedAt: fetchedAt });
      }

      return freshMailboxes;
    })
    .catch(e => {
      console.warn('[loadMailboxes] Server fetch failed (non-fatal):', e.message);
      return null;
    });

  return { cachedEntry, localMailboxes, effectiveMailbox, serverMailboxesPromise };
}

function _mailboxesChanged(current, fresh) {
  if (!current || !fresh) return true;
  if (current.length !== fresh.length) return true;

  const pathMap = new Map();
  const walk = (nodes, map) => {
    for (const n of nodes) {
      // A Graph folder's own count counts too: the store's copy is what page
      // one is counted with, and a listing it ignored stayed on disk only.
      map.set(n.path, `${n.children?.length || 0}|${n._graphTotal ?? ''}`);
      if (n.children?.length) walk(n.children, map);
    }
  };
  walk(current, pathMap);

  const freshMap = new Map();
  walk(fresh, freshMap);

  if (pathMap.size !== freshMap.size) return true;
  for (const [path, shape] of pathMap) {
    if (freshMap.get(path) !== shape) return true;
  }
  return false;
}

function isSuspiciousEmptyMailboxResult(freshMailboxes, cachedEntry) {
  if (!freshMailboxes || freshMailboxes.length > 0) return false;
  if (!cachedEntry) return false;
  const priorMailboxes = cachedEntry.lastKnownGoodMailboxes || cachedEntry.mailboxes;
  return isMailboxTreeComplete(priorMailboxes);
}

function isSuspiciousEmptyEmailResult(serverTotal, cachedHeaders, savedEmailIds) {
  if (serverTotal > 0) return false;
  const cachedTotal = cachedHeaders?.totalEmails || cachedHeaders?.lastKnownGoodTotalEmails || 0;
  const savedCount = savedEmailIds?.size || 0;
  return cachedTotal > 0 || savedCount > 0;
}

/**
 * _loadServerEmailsViaGraph — Graph API server stream for activateAccount.
 */
async function _loadServerEmailsViaGraph(account, accountId, activeMailbox, uidMap, signal, trace, useMailStoreRef) {
  const savedEmailIds = useMailStoreRef.getState().savedEmailIds;

  await _restoreGraphIdMap(accountId, activeMailbox);
  if (signal.aborted) return;

  let mailboxes = useMailStoreRef.getState().mailboxes || [];
  let targetFolder = mailboxes.find(m => m.path === activeMailbox && m._graphFolderId);

  if (!targetFolder) {
    const graphFolders = await api.graphListFolders(account);
    await adoptGraphFolderKeysFromListing(account, graphFolders);
    if (signal.aborted) return;
    mailboxes = graphFoldersToMailboxes(graphFolders);
    useMailStoreRef.setState({ mailboxes, mailboxesFetchedAt: Date.now() });
    db.saveMailboxes(accountId, mailboxes);
    targetFolder = mailboxes.find(m => m.path === activeMailbox);
  }

  if (!targetFolder || !targetFolder._graphFolderId) {
    console.warn('[activateAccount:graph] No matching folder for', activeMailbox);
    useMailStoreRef.setState({ loading: false, loadingMore: false, connectionStatus: 'connected', connectionError: null, connectionErrorType: null });
    return;
  }

  const result = await _listGraphMessages(
    accountId, activeMailbox, account, targetFolder._graphFolderId
  );
  if (signal.aborted) return;

  const headers = result.headers || [];

  const serverEmails = headers.map((email, idx) => ({
    ...email,
    displayIndex: idx,
    isLocal: savedEmailIds.has(vaultKey(accountId, activeMailbox, email.uid)),
    source: 'server',
  }));
  uidMap.merge(serverEmails);

  // One page is not the folder: with a next page behind it the total is the
  // folder's own count, or load-more has nothing to count toward. Read again:
  // the folder list may have landed while this page was on the wire.
  const folderTotal = useMailStoreRef.getState().mailboxes?.find(m => m.path === activeMailbox)?._graphTotal ?? targetFolder._graphTotal;
  const serverTotal = result.nextLink ? Math.max(serverEmails.length, folderTotal || 0) : serverEmails.length;
  const sorted = uidMap.toSortedArray();

  if (signal.aborted) return;

  commitToStore(uidMap, signal, accountId, useMailStoreRef, serverVerifiedPatch({
    totalEmails: serverTotal,
    hasMoreEmails: !!result.nextLink,
    currentPage: 1,
    // This listing keeps no older rows, so its cursor is the page's own.
    _graphCursor: graphCursorAfter(`${accountId}:${activeMailbox}`, headers, null),
    serverUids: serverUids(sorted.map(e => e.uid), { complete: !result.nextLink }),
  }));

  if (!useMailStoreRef.getState().unifiedInbox) {
    _saveRestore(_buildRestoreDescriptor(useMailStoreRef.getState()));
  }
  // Read again: the commit above may have carried a local flag write into the uidMap.
  db.saveEmailHeaders(accountId, activeMailbox, uidMap.toSortedArray(), serverTotal)
    .catch(e => console.warn('[activateAccount:graph] Failed to cache headers:', e));

  trace.end('graph-done', { count: sorted.length });
}

/**
 * Keep the mailbox we're leaving in memory so switching back doesn't re-read
 * every sidecar off disk (one file per message — 15k for a large mailbox).
 *
 * Snapshots the STORE, not the disk read that seeded it: flag changes made
 * during the visit (mark read, star) are written to sidecars without moving
 * `_meta.json`, so a disk-time snapshot would fail to look stale and would
 * serve pre-read flags back on return.
 *
 * Fire-and-forget — a failure here only costs the next switch a disk walk.
 */
function _memoizeOutgoing(accountId, mailbox, emails) {
  if (!accountId || !mailbox || mailbox === 'UNIFIED' || !emails?.length) return;
  // Optimistic sent rows aren't on disk yet; counting them could let a partial
  // set clear the completeness bar and be recalled as if whole.
  const settled = emails.filter(e => !e._optimistic);
  db.getEmailHeadersMeta(accountId, mailbox)
    .then(meta => memoRemember(accountId, mailbox, settled, meta))
    .catch(() => {});
}

/**
 * Resume the cache drain when the list on screen is short of what we hold.
 *
 * The paths that verify the server against the CACHE return without touching
 * the list — correctly, since nothing changed server-side. But the list is a
 * window onto that cache and can be short of it, and no one else re-checks:
 * every later activation asks the same question, gets "unchanged", and returns.
 * The IMAP fallback already re-arms the drain this way (the CONDSTORE branches
 * in `loadServerEmails`); the daemon's probe-unchanged branch did not, which is
 * how a list stuck at "3 of 11 emails" survived any number of reload clicks.
 */
async function _resumeDrainIfWindowShort(accountId, mailbox, signal, useMailStoreRef, get) {
  const meta = await db.getEmailHeadersMeta(accountId, mailbox).catch(() => null);
  if (signal.aborted) return;

  const state = useMailStoreRef.getState();
  if (state.activeAccountId !== accountId || state.activeMailbox !== mailbox) return;

  const patch = shortWindowPatch(state.emails.length, meta);
  if (!patch) return;

  console.log('[activateAccount] Window short of cache for %s/%s (%d of %d) — resuming drain',
    accountId, mailbox, state.emails.length, patch.totalEmails);
  useMailStoreRef.setState(patch);

  const timer = getLoadMoreTimer();
  if (timer) clearTimeout(timer);
  setLoadMoreTimer(setTimeout(() => { setLoadMoreTimer(null); get().loadMoreEmails(); }, 200));
}

function commitToStore(uidMap, signal, accountId, useMailStoreRef, extras = {}) {
  if (signal.aborted) return;
  const store = useMailStoreRef.getState();
  if (store.activeAccountId !== accountId) return;

  // The uidMap was built from disk reads and server answers that all began
  // before now: a flag the user wrote since the last commit (opening a message
  // marks it read) is in the store, not in these rows. Merge it back in, and
  // into the uidMap, so the caller's sidecar write carries it too.
  let sortedEmails = uidMap.toSortedArray();
  const rebased = rebaseFlags(uidMap.committed, store.emails, sortedEmails, store);
  if (rebased !== sortedEmails) {
    uidMap.replaceRows(rebased);
    sortedEmails = uidMap.toSortedArray();
  }

  // Preserve optimistic sent-email entries that have not yet been reconciled
  // by the server copy. IMAP APPEND can lag the UI by >8s on slow servers;
  // wiping them here would make a just-sent email vanish from the Sent list
  // until the next refresh. Match by messageId (set by the optimistic insert).
  const freshMessageIds = new Set(sortedEmails.map(e => e.messageId).filter(Boolean));
  const optimisticSurvivors = (store.emails || []).filter(
    e => e._optimistic && e._accountId === accountId && !freshMessageIds.has(e.messageId)
  );
  const merged = optimisticSurvivors.length > 0
    ? [...optimisticSurvivors, ...sortedEmails]
    : sortedEmails;

  uidMap.committed = merged;
  useMailStoreRef.setState({
    emails: merged,
    totalEmails: (extras.totalEmails ?? sortedEmails.length) + optimisticSurvivors.length,
    loadedRanges: [{ start: 0, end: merged.length }],
    ...extras,
  });

  useMailStoreRef.getState().updateSortedEmails();
}


// ── Main activateAccount workflow ──

export async function activateAccount(accountId, mailbox, options = {}) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  const set = (s) => useMailStore.setState(typeof s === 'function' ? s(get()) : s);
  const useMailStoreRef = { getState: get, setState: (s) => useMailStore.setState(s) };
  // 'UNIFIED' is the All Inboxes pseudo-folder, not a folder of any account.
  // Callers that re-activate "the view on screen" pass `activeMailbox || 'INBOX'`
  // (the network retry timer, change-server, settings saves), and while All
  // Inboxes shows that is 'UNIFIED'. Activating it wrote a half-switched state
  // (All Inboxes header, the account's own untagged rows) in which a bare uid
  // names no message, so opening a row failed with "Cannot tell which account
  // and folder hold message N". The view still on screen is repainted as what it
  // is; once the user has moved on, the late call is dropped.
  if (mailbox === 'UNIFIED') {
    const live = get();
    if (live.unifiedInbox && live.activeMailbox === 'UNIFIED') return live.loadUnifiedInbox?.(null, live.unifiedFolder || 'INBOX');
    return;
  }
  const activationTrace = createPerfTrace('activateAccount', { accountId, mailbox });

  _resetNetworkRetry();

  if (_activeController) _activeController.abort('account-switch');
  const _loadAbortController = getLoadAbortController();
  if (_loadAbortController) _loadAbortController.abort('account-switch');
  _activeController = new AbortController();
  const { signal } = _activeController;
  const draftFrame = await refreshDraftProjection();
  if (signal.aborted) return;

  let account = get().accounts.find(a => a.id === accountId);
  if (!account) {
    activationTrace.end('missing-account');
    return;
  }

  // Skip descriptor restore on background refresh — it must do a full load,
  // otherwise it re-enters the descriptor path and loops infinitely.
  const isBackgroundRefresh = options._backgroundRefresh === true;

  // The folder to reopen this account on is the one the user asked for, and
  // it is recorded here, at the click, before any await or early return. It
  // used to be written only at the tail of the cold path, so a click that
  // painted from the restore descriptor (or was superseded by the next click)
  // never recorded itself, and the account came back on a folder already left.
  if (!isBackgroundRefresh && mailbox && mailbox !== 'UNIFIED') {
    useSettingsStore.getState().setLastMailbox(accountId, mailbox);
  }

  const { activeAccountId: currentAccountId, emails: currentEmails, totalEmails: currentTotalEmails } = get();
  const isMailboxSwitch = currentAccountId === accountId;

  if (currentAccountId && currentAccountId !== accountId && (currentEmails.length > 0 || currentTotalEmails > 0)) {
    _saveRestore(_buildRestoreDescriptor(get()));
    _memoizeOutgoing(currentAccountId, get().activeMailbox, currentEmails);
  }
  const previousMailbox = get().activeMailbox;
  if (isMailboxSwitch && previousMailbox && previousMailbox !== mailbox && previousMailbox !== 'UNIFIED') {
    _saveRestore(_buildRestoreDescriptor(get(), previousMailbox));
    _memoizeOutgoing(currentAccountId, previousMailbox, currentEmails);
  }
  // Refresh, or a retry, of the view already on screen. The memo never holds
  // that view (see headerMemo), so the store's own rows are the set to keep —
  // repainting from a 500-row read restarted the list at "500 of N" and
  // drained the rest again. Any other activation leaves the view, and the
  // on-screen stamp with it.
  const reactivatesView = isMailboxSwitch && previousMailbox === mailbox
    && !get().unifiedInbox && !get().mailboxScope;
  if (!reactivatesView) memoClearOnScreen();

  const viewMode = get().viewMode || 'all';
  // Keyed on the requested folder for an account switch too. Keying on the
  // outgoing account's folder could paint the incoming account on a folder
  // other than the one just recorded above.
  // A local folder is read from the vault alone, which is quick: its paint
  // must not come from a snapshot that carries its rows as server rows.
  const restored = !isBackgroundRefresh && !isLocalMailbox(get().localFolders, accountId, mailbox)
    ? _getRestore(accountId, mailbox, viewMode) : null;
  if (restored) {
    const isAccountSwitch = !isMailboxSwitch;
    const label = isAccountSwitch ? t('settings.storage.account') : t('svc.activateAccount.mailbox');

    // The descriptor holds a 50-row window, but the complete set for this
    // mailbox is usually still in memory from the last visit — paint that.
    // Painting 50 rows against a totalEmails of 9,065 is what made the counter
    // drop and climb again on every switch, and the memo was only consulted
    // afterwards, by which point a background sync had often invalidated it.
    // Freshness is the background refresh's job either way.
    const memoPainted = memoPeek(accountId, restored.mailbox || mailbox);
    // Optimistic sent rows are excluded from the memo (they aren't on disk yet)
    // but the descriptor window carries them. Painting the memo alone would make
    // a send still waiting on IMAP APPEND vanish from Sent on a switch away and
    // back — the store is where `commitToStore` looks to preserve them, and this
    // setState replaces it.
    const optimistic = memoPainted
      ? restored.firstWindow.filter(e => e._optimistic)
      : [];
    // The window is the list as drawn, mail only the vault holds included. Painted as a server row,
    // such a mail lost its "only copy" mark and counted as mail the server has.
    const restoredPaint = !memoPainted
      ? restored.firstWindow.filter(e => !isVaultRow(e))
      : optimistic.length
        ? [...optimistic, ...memoPainted]
        : memoPainted;
    // The view on screen already shows its rows; a placeholder window over
    // them would only shrink the list. Unless it is the shorter of the two.
    const ownPaint = reactivatesView && currentEmails.length >= restoredPaint.length;
    // The store's own rows are read where they are painted, not here: the
    // awaits below (the folder list's disk read) are long enough for a flag to
    // be written, and a snapshot from the top of the activation puts it back.
    let painted = ownPaint ? currentEmails : restoredPaint;

    console.log('[activateAccount] %s restore HIT for %s:%s — rendering %d headers (%s)',
      label, accountId, restored.mailbox, painted.length,
      memoPainted ? 'in-memory set' : t('svc.activateAccount.firstWindow'));
    invalidateChatAndThreadCaches();

    // The descriptor snapshots whatever the store held, so it can carry the
    // INBOX placeholder from a session whose folder fetch failed. Painting that
    // over a cache that has since been filled is what left the sidebar (and the
    // Move dropdown) showing one folder for good — the background refresh that
    // follows sees a fresh cache, fetches nothing, and writes nothing.
    let restoredMailboxes = restored.mailboxes;
    if (!isMailboxTreeComplete(restoredMailboxes)) {
      const cachedMailboxEntry = await db.getCachedMailboxEntry(accountId);
      restoredMailboxes = pickMailboxList(restored.mailboxes, cachedMailboxEntry?.mailboxes);
    }

    if (ownPaint) painted = get().emails;

    // The descriptor lists bare uids of its own folder; the store's sets are keyed.
    const restoredFolder = restored.mailbox || mailbox;
    painted = projectDraftRows(painted, accountId, restoredFolder, draftFrame);
    const restoredSavedIds = vaultKeys(accountId, restoredFolder, projectDraftUids(restored.firstWindowSavedUids || [], accountId, restoredFolder, draftFrame));
    const restoredArchivedIds = vaultKeys(accountId, restoredFolder, projectDraftUids(restored.firstWindowArchivedUids || [], accountId, restoredFolder, draftFrame));
    // The descriptor only lists saved/archived UIDs for its own window; past it,
    // recover them from the rows, which carry the flags.
    for (const e of painted) {
      if (e.isLocal) restoredSavedIds.add(vaultKey(accountId, restoredFolder, e.uid));
      if (e.isArchived) restoredArchivedIds.add(vaultKey(accountId, restoredFolder, e.uid));
    }

    // A newer activation has already aborted this one — the awaits above are
    // where that happens. Painting anyway puts the OLD mailbox back and then
    // re-enters activateAccount for it below, so the switch the user made last
    // is the one that loses. That is what a double click looks like: two
    // activations in flight, and the first one writing last.
    if (signal.aborted) {
      activationTrace.end('aborted-before-restore');
      return;
    }

    useMailStore.setState({
      activeAccountId: accountId,
      activeMailbox: restored.mailbox || mailbox,
      unifiedInbox: false,
      mailboxScope: null,
      unifiedGroup: null,
      emails: painted,
      localEmails: reactivatesView ? get().localEmails
        : projectDraftRows(restored.firstWindow.filter(isVaultRow), accountId, restoredFolder, draftFrame),
      totalEmails: ownPaint ? currentTotalEmails : restored.totalEmails,
      // All three were previously left at the OUTGOING account's values, so
      // pagination and range loading ran against a window that no longer
      // existed. `hasMoreEmails` is false rather than `painted.length <
      // totalEmails` on purpose: this paint is a placeholder, and a placeholder
      // must not arm pagination. On a 50-row window it would immediately fire
      // `loadMoreEmails`, whose `_drainCache` slices by UID order the window
      // doesn't follow — racing the background refresh that is about to set the
      // real value a few milliseconds later.
      hasMoreEmails: false,
      loadedRanges: [{ start: 0, end: painted.length }],
      cachedCount: 0,
      // The outgoing account's drain may still be in flight holding this true;
      // leaving it set would block pagination for the incoming one.
      loadingMore: false,
      savedEmailIds: restoredSavedIds,
      archivedEmailIds: restoredArchivedIds,
      mailboxes: restoredMailboxes,
      mailboxesFetchedAt: restored.mailboxesFetchedAt ?? null,
      // A descriptor written before serverUids was carried has no such field;
      // its absence is "unproven", never "complete". Same for one snapshotted
      // from an unproven state — this restores the claim, it cannot invent one.
      serverUids: restored.serverUids ?? NO_SERVER_UIDS,
      // A descriptor written before every key named its folder holds a bare
      // uid: read it as a row of the folder it describes.
      selectedEmailId: restored.selectedUid == null || restored.selectedUid === ''
        ? null
        : _parseSelKey(restored.selectedUid).accountId
          ? restored.selectedUid
          : _selKey({ _accountId: accountId, _mailbox: restoredFolder, uid: restored.selectedUid }),
      selectedEmail: null,
      selectedEmailSource: null,
      selectedThread: null,
      followReply: null,
      selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(),
      loading: false,
      loadingMore: false,
      error: null,
      restoring: true,
    });
    get().updateSortedEmails();
    activationTrace.mark('descriptor-restored', { paintedCount: painted.length });

    if (signal.aborted) {
      activationTrace.end('aborted-after-restore');
      return;
    }
    // The background pass skips the post-sync badge sweep. A foreground
    // descriptor paint still needs one, especially after Refresh invalidated
    // the native folder timestamp to read a changed closed folder now.
    if (get().activeAccountId === accountId && get().activeMailbox === restoredFolder) {
      const statusAccount = get().accounts.find(a => a.id === accountId) || account;
      refreshFolderStatus(statusAccount, get().mailboxes, restoredFolder)
        .catch(e => console.warn('[folderStatus] STATUS sweep failed:', e));
      refreshActivityForSmart(accountId, get().mailboxes);
    }
    get().activateAccount(accountId, restored.mailbox || mailbox, { _backgroundRefresh: true }).catch(() => {});
    setTimeout(() => get().loadSentHeaders(accountId), 150);

    activationTrace.end('cache-hit-return');
    return;
  }

  invalidateChatAndThreadCaches();
  setLoadEmailsRetried(false);

  // Same reason as the restore path above: an activation that has already been
  // superseded must not write its own account and mailbox over the newer one.
  if (signal.aborted) {
    activationTrace.end('aborted-before-clear');
    return;
  }

  if (reactivatesView && currentEmails.length && !isBackgroundRefresh) {
    // The folder on screen read again (the network retry, a repaired connection, a settings save):
    // its rows stay until the ones read take their place.
    useMailStore.setState({ connectionError: null, connectionErrorType: null, error: null });
  } else if (!isBackgroundRefresh) {
    // The reader is cleared only when this really is a move to another view —
    // Refresh and the network retry come through here for the folder already
    // on screen, and closing the open message on one of those reads as the app
    // throwing away what you were reading. The unread filter's keep set is
    // scoped to the view, so it goes with the same set.
    const reader = readerClearOnNavigation(useMailStore.getState(), accountId, mailbox);
    useMailStore.setState({
      activeAccountId: accountId,
      activeMailbox: mailbox,
      unifiedInbox: false,
      mailboxScope: null,
      unifiedGroup: null,
      // Clear stale data from previous account/mailbox — prevents cross-account bleed
      emails: [],
      localEmails: [],
      sentEmails: [],
      sortedEmails: [],
      totalEmails: 0,
      savedEmailIds: new Set(),
      archivedEmailIds: new Set(),
      serverUids: NO_SERVER_UIDS,
      cachedCount: 0,
      _graphCursor: null,
      hasMoreEmails: true,
      currentPage: 1,
      loading: true,
      ...reader,
      ...(Object.keys(reader).length ? { unreadKeep: new Set() } : {}),
      connectionError: null,
      connectionErrorType: null,
      error: null,
    });
  }

  const uidMap = new UidMap(null);
  // What is on screen as this activation begins (a restore paint, or nothing):
  // the base of the first commit's flag merge.
  uidMap.committed = get().emails;

  const mbResult = await loadMailboxes(accountId, account, mailbox, signal, useMailStoreRef, { isBackgroundRefresh });
  if (!mbResult || signal.aborted) return;
  const { effectiveMailbox: resolvedMailbox, serverMailboxesPromise } = mbResult;
  // A vault-only folder (MBOX import mode 3): no server holds it, so there is
  // nothing to sync, probe or fetch. Its list is a vault read, below.
  const localFolder = isLocalMailbox(get().localFolders, accountId, resolvedMailbox);
  // The proof in place before either half runs. A different, complete one at
  // paint time was written during this activation — see loadLocalEmails.
  const serverUidsAtStart = get().serverUids;

  const loadLocalEmails = async () => {
    if (signal.aborted) return;
    const localTrace = createPerfTrace('loadLocal', { accountId, mailbox: resolvedMailbox });

    try {
      const effectiveMailbox = resolvedMailbox;

      // Prefer the headers still in memory from the last time this mailbox was
      // open. Reading them back off disk means one file per message — 15,000
      // reads and parses for a large mailbox — and it ran on every switch,
      // which is why the list restarted at "500 of 15,065" and climbed each
      // time. `_meta.json` is read either way and doubles as the staleness
      // check, so a hit costs nothing extra and a miss costs nothing either.
      // Before the meta read: rows read after it are at least this fresh.
      const readAt = Date.now();
      // The vault listing only marks rows as saved: a slow drive holds back the
      // marks, never the rows (`paintVault` below).
      const vaultRead = db.getVaultUidSets(accountId, effectiveMailbox, draftFrame).catch(() => null);
      const memoMeta = await db.getEmailHeadersMeta(accountId, effectiveMailbox);
      if (signal.aborted) return;
      // On a stamp mismatch this re-reads only the sidecars that moved (readdir
      // + mtime, then one read per changed UID) instead of discarding the set —
      // a single new message used to cost a full re-read of the mailbox.
      const memoIo = {
        listCachedUids: db.listCachedUids,
        getEmailHeadersByUids: db.getEmailHeadersByUids,
      };
      // Re-activating the view on screen: its rows are already in the store —
      // brought up to date the same way, if they hold at least what the
      // 500-row read below would (a short window is better refilled by it).
      const ownRows = reactivatesView && effectiveMailbox === mailbox
        ? currentEmails.filter(e => !e._optimistic)
        : [];
      // Checked synchronously, so an activation this cannot serve (no stamp, no
      // meta) awaits exactly what it did before. The disk paint's timing is
      // load-bearing: loadServerEmails only refuses to certify completeness
      // over rows a disk paint merged EARLIER, so an extra await here let the
      // paint land after it and put an unvouched row under a complete set.
      const ownRowsCover = ownRows.length > 0 && memoMeta?.totalCached > 0
        && memoIsOnScreen(accountId, effectiveMailbox)
        && ownRows.length >= Math.min(500, memoMeta.totalCached);
      const recalled = await memoRecall(accountId, effectiveMailbox, memoMeta, memoIo)
        ?? (ownRowsCover
          ? await memoRecallOnScreen(accountId, effectiveMailbox, ownRows, memoMeta, memoIo)
          : null);
      if (signal.aborted) return;
      // The memo keeps rows as they were left, before the search index read
      // any body that landed since; a disk read stamps the preview line, so
      // the memo's rows get the same stamp (one read of the first window).
      const memoized = recalled ? await stampIndexPreviews(accountId, effectiveMailbox, recalled) : null;
      if (signal.aborted) return;
      const cachedHeaders = memoized
        ? {
            emails: memoized,
            totalEmails: memoMeta?.totalEmails ?? memoized.length,
            totalCached: memoMeta?.totalCached ?? memoized.length,
            uidValidity: memoMeta?.uidValidity ?? null,
            serverUids: null,
          }
        : await db.getEmailHeadersPartial(accountId, effectiveMailbox, 500);
      if (signal.aborted) return;
      if (memoized) {
        console.log('[activateAccount] Reused %d in-memory headers for %s/%s — no disk walk',
          memoized.length, accountId, effectiveMailbox);
      }

      const PENDING = {};
      let vault = await Promise.race([vaultRead, new Promise(r => setTimeout(r, 0, PENDING))]);
      if (signal.aborted) return;
      let rawArchivedEmailIds, archivedEmailIds, savedEmailIds;
      const readVaultIds = () => {
        const known = vault === PENDING ? null : vault;
        rawArchivedEmailIds = known?.archived ?? null;
        // I-5: `null` means "could not read" — fall back to the store's current
        // archivedEmailIds rather than adopting "nothing is archived". By the
        // time this resolves the store already holds THIS account's ids (set
        // above: restoredArchivedIds on the restore path, or an empty Set on
        // the fresh path) — never the outgoing account's. Do not fall back to
        // `restored?.archivedEmailIds`: no restore descriptor has that key (both
        // builders emit `firstWindowArchivedUids`, capped at ~50 uids), so that
        // fallback silently collapsed to `new Set()` on every failed read.
        archivedEmailIds = vaultKeys(accountId, effectiveMailbox, rawArchivedEmailIds) ?? get().archivedEmailIds ?? new Set();
        // Same rule for the saved ids: unknown keeps THIS account's store value.
        savedEmailIds = vaultKeys(accountId, effectiveMailbox, known?.saved) ?? get().savedEmailIds ?? new Set();
      };
      const markSaved = (e) => {
        const key = vaultKey(accountId, effectiveMailbox, e.uid);
        return { ...e, isLocal: savedEmailIds.has(key), isArchived: archivedEmailIds.has(key) };
      };
      // The listing landed after the rows: the same marks, on what is shown by now.
      const paintVault = async () => {
        if (vault !== PENDING) return;
        let shown = get();
        vault = await vaultRead;
        // Mail saved or removed meanwhile is newer than this listing: list again.
        while (!signal.aborted && vault
          && (get().savedEmailIds !== shown.savedEmailIds || get().archivedEmailIds !== shown.archivedEmailIds)) {
          shown = get();
          vault = await db.getVaultUidSets(accountId, effectiveMailbox, draftFrame).catch(() => null);
        }
        if (signal.aborted || !vault) return;
        readVaultIds();
        setArchivedGroup(accountId, effectiveMailbox, rawArchivedEmailIds);
        uidMap.replaceRows(uidMap.toSortedArray().map(markSaved));
        useMailStore.setState({
          savedEmailIds: projectDraftKeyedUids(savedEmailIds, accountId, effectiveMailbox, draftFrame),
          archivedEmailIds: projectDraftKeyedUids(archivedEmailIds, accountId, effectiveMailbox, draftFrame),
          emails: get().emails.map(markSaved),
        });
        get().updateSortedEmails();
      };
      readVaultIds();
      localTrace.mark('cache-loaded', {
        cachedCount: cachedHeaders?.emails?.length || 0,
        archivedCount: archivedEmailIds.size,
        savedCount: savedEmailIds.size,
      });

      // How much of the mailbox the sidecar cache holds. The progress indicator
      // reads this instead of the store window, which is a view onto the cache
      // and can legitimately shrink.
      setArchivedGroup(accountId, effectiveMailbox, rawArchivedEmailIds);
      useMailStore.setState({
        savedEmailIds: projectDraftKeyedUids(savedEmailIds, accountId, effectiveMailbox, draftFrame),
        archivedEmailIds: projectDraftKeyedUids(archivedEmailIds, accountId, effectiveMailbox, draftFrame),
        cachedCount: memoMeta?.totalCached ?? 0,
      });

      if (cachedHeaders && cachedHeaders.emails.length > 0) {
        const headersWithSource = projectDraftRows(cachedHeaders.emails, accountId, effectiveMailbox, draftFrame)
          .map(e => ({ ...markSaved(e), source: e.source || 'cache' }));
        // loadServerEmails refuses to certify completeness only over rows this
        // paint merged EARLIER. When the server half won the race and already
        // proved the set, a cache row it did not list is one the server does
        // not hold; merging it now would put an unvouched row under a complete
        // set. Downgrading the proof instead is not recoverable in place (see
        // the serverUids comment below), so the row is left out.
        const proven = get().serverUids;
        uidMap.merge(proven.complete && proven !== serverUidsAtStart
          ? headersWithSource.filter(e => proven.uids.has(e.uid))
          : headersWithSource);

        if (cachedHeaders.uidValidity != null) {
          uidMap.checkUidValidity(cachedHeaders.uidValidity);
        }

        const cachedTotal = cachedHeaders.totalEmails || cachedHeaders.emails.length;
        const cachedHasMore = cachedHeaders.emails.length < cachedTotal;
        commitToStore(uidMap, signal, accountId, useMailStoreRef, {
          loading: false,
          // Deliberately does NOT touch `loadingMore`. This is the first paint,
          // not pagination — and it raced `loadServerEmails`, whose `finally`
          // clears the flag on every exit. Since the sync probe made the server
          // half return in ~100ms, it finished FIRST and the disk half's `true`
          // became the permanent value, so `loadMoreEmails` (which returns early
          // on `loadingMore`) never ran again: the list stuck at 500 of 9,065
          // with nothing loading. Only loadMoreEmails owns this flag now.
          totalEmails: cachedTotal,
          hasMoreEmails: cachedHasMore,
          _graphCursor: null, // the list is the cache's again: no listing has set a position yet
          currentPage: Math.ceil(cachedHeaders.emails.length / 200) || 1,
          // The header cache stores a uid list but never records whether it
          // was a complete enumeration, so a restore from it can only ever be
          // incomplete. Claiming otherwise is what let a cache-derived set
          // masquerade as proof of server absence.
          //
          // It must not run the other way either. This is a disk paint — it
          // carries strictly less information than a live enumeration, so when
          // the store already holds a proven one for this mailbox it has
          // nothing to add and writing at all would destroy the proof. That
          // downgrade is not recoverable in place: an "unchanged" probe verdict
          // never re-proves anything, so the row sits on the honest-but-useless
          // "server unknown" icon until something forces a full sync.
          ...(cachedHeaders.serverUids && !get().serverUids.complete
            ? { serverUids: serverUids(cachedHeaders.serverUids, { complete: false }) }
            : {}),
        });
        // The store holds this set now: drop its memo entry (the next switch
        // away memoizes it afresh) and stamp it as the view's. Same guards as
        // commitToStore, which returns silently on either.
        if (!signal.aborted && useMailStoreRef.getState().activeAccountId === accountId) {
          memoAdopt(accountId, effectiveMailbox, memoMeta, readAt);
        }
        localTrace.mark('first-paint', { emailCount: cachedHeaders.emails.length });
        await paintVault();

        // Persist a restore descriptor for this mailbox NOW — previously this
        // only happened on switch-away, so the first visit to any non-INBOX
        // folder (e.g. Spam/Junk) stayed on the slow path until the user
        // navigated away and back. Saving here makes subsequent visits
        // instant, matching INBOX behavior.
        if (!isBackgroundRefresh && !signal.aborted) {
          try {
            _saveRestore(_buildRestoreDescriptor(get(), resolvedMailbox));
          } catch (e) {
            console.warn('[activateAccount] Failed to save early restore descriptor:', e);
          }
        }

        if (resolvedMailbox === 'INBOX') {
          void recountInbox(accountId, cachedHeaders);
        }
      } else if (savedEmailIds.size > 0 && !isBackgroundRefresh) {
        // Expected recovery, not an anomaly: the sync that follows repopulates
        // the cache. No suspectEmptyServerData here — the disk walk can finish
        // after the server half's clear, leaving the banner stuck all session.
        console.warn(
          '[activateAccount] Cache empty but Maildir has %d saved emails for %s/%s — rebuilding silently',
          savedEmailIds.size, accountId, effectiveMailbox
        );
        useMailStore.setState({ loading: true });
      } else if (!isBackgroundRefresh) {
        useMailStore.setState({ loading: true });
      }

      // One whole mailbox at rest: the folder just left. Touring folders never
      // recalls (so never forgets) the ones left earlier. Here, not before the
      // adoption above — a hit makes the incoming set the most recent entry.
      memoTrim(1);

      await paintVault();
      if (signal.aborted) return;
      if (archivedEmailIds.size > 0) {
        const archivedAccount = accountId;
        // The daemon takes this folder's bare uids, not the store's keys.
        readArchivedRows(useMailStore, accountId, effectiveMailbox, rawArchivedEmailIds ?? vaultUids(archivedEmailIds, accountId, effectiveMailbox), {
          here: () => !signal.aborted && get().activeAccountId === archivedAccount,
          project: rows => projectDraftRows(rows, accountId, effectiveMailbox, draftFrame), draftFrame,
        }).catch(e => console.warn('[activateAccount] getArchivedEmails failed:', e));
      }

      localTrace.end('done');
    } catch (e) {
      console.warn('[activateAccount] Local stream failed (non-fatal):', e);
    }
  };

  const loadServerEmails = async () => {
    if (signal.aborted) return;
    const serverTrace = createPerfTrace('loadServer', { accountId, mailbox });

    try {
      const resolved = await resolveServerAccount(accountId, account);
      if (signal.aborted) return;
      serverTrace.mark('token-ready');

      if (!resolved.ok) {
        if (!signal.aborted) {
          useMailStore.setState({
            connectionStatus: 'error',
            connectionError: t('svc.activateAccount.passwordKeychainReEnterUnder'),
            connectionErrorType: 'passwordMissing',
            loading: false,
            loadingMore: false,
          });
        }
        serverTrace.end('missing-credentials');
        return;
      }
      account = resolved.account;

      const effectiveMailbox = get().activeMailbox;

      if (isGraphAccount(account)) {
        await _loadServerEmailsViaGraph(account, accountId, effectiveMailbox, uidMap, signal, serverTrace, useMailStoreRef);
        return;
      }

      const daemonHealth = getDaemonHealth();
      if (daemonHealth.alive) {
        try {
          const syncAccount = toSyncAccount(account, accountId);

          // Ask the cheap question first: has anything actually changed since
          // the cache was written? One SELECT beats `sync.now` plus a blocking
          // 30s `sync.wait`, and switching between accounts hits this path on
          // every single switch. Anything but a clean "unchanged" syncs.
          const probe = await mailboxIsUnchanged(account, accountId, effectiveMailbox);
          // probe.unchanged answers "has the server moved since the cache was
          // written" — a different question from "do we have a complete
          // enumeration". A descriptor-restore paint (this file, the
          // NO_SERVER_UIDS sites) legitimately empties the uid set on every
          // switch back to a mailbox, and this probe alone can never
          // recover it: an unchanged verdict says nothing was missed, not
          // that anything was ever found. Short-circuiting on probe.unchanged
          // regardless of completeness is what let a reset survive forever
          // — completeness can only go false->true through an actual sync
          // (below), so skip the shortcut and fall through to one whenever
          // completeness is still unproven. Once a sync re-establishes it,
          // subsequent unchanged checks (including probed-recently) take the
          // shortcut again — this only costs a sync once per reset, not once
          // per check.
          if (probe.unchanged && get().serverUids.complete) {
            console.log('[activateAccount] %s/%s unchanged (%s) — skipping sync',
              accountId, effectiveMailbox, probe.reason);
            if (probe.verificationRef) {
              await markVerified(accountId, effectiveMailbox, { verificationRef: probe.verificationRef });
            }
            if (!signal.aborted) {
              useMailStore.setState(serverVerifiedPatch());
              // "Unchanged" is about the cache, not about what we are showing.
              await _resumeDrainIfWindowShort(accountId, effectiveMailbox, signal, useMailStoreRef, get);
            }
            serverTrace.end('probe-unchanged', { reason: probe.reason });
            return;
          }
          if (probe.unchanged) {
            console.log('[activateAccount] %s/%s unchanged but completeness is unproven — syncing to (re-)prove it',
              accountId, effectiveMailbox);
          }
          console.log('[activateAccount] %s/%s needs sync (%s)',
            accountId, effectiveMailbox, probe.reason);

          serverTrace.mark('daemon-sync-start');
          console.log('[activateAccount] Triggering daemon sync for', accountId, effectiveMailbox);
          const { ticket } = await syncNow(syncAccount, effectiveMailbox);

          console.log('[activateAccount] Waiting for daemon sync completion...');
          const syncResult = await waitForSync(ticket, 30000);
          console.log('[activateAccount] Daemon sync result:', JSON.stringify(syncResult));
          if (signal.aborted) return;

          serverTrace.mark('daemon-sync-complete', {
            success: syncResult?.success,
            newEmails: syncResult?.new_emails,
            total: syncResult?.total_emails,
          });

          if (syncResult?.success) {
            await markVerified(accountId, effectiveMailbox, { ticket });
            console.log('[activateAccount] Re-reading cache after daemon sync...');
            const freshCache = await db.getEmailHeadersPartial(accountId, effectiveMailbox, 500);
            console.log('[activateAccount] Cache read:', freshCache?.emails?.length, 'emails, total:', freshCache?.totalEmails);
            if (signal.aborted) return;

            if (freshCache?.emails?.length > 0) {
              const headersWithSource = freshCache.emails.map(e => ({
                ...e,
                source: 'cache',
                isLocal: get().savedEmailIds.has(vaultKey(accountId, effectiveMailbox, e.uid)),
                isArchived: get().archivedEmailIds.has(vaultKey(accountId, effectiveMailbox, e.uid)),
              }));

              // Drop rows the daemon pruned as expunged. merge() alone can't do
              // this — it never removes. Only prune within the UID range this
              // read actually covers: below its lowest UID we have no evidence,
              // and the read is capped at 500 while uidMap may hold far more.
              const freshUids = new Set(freshCache.emails.map(e => e.uid));
              const lowestFresh = freshCache.emails.reduce((min, e) => Math.min(min, e.uid), Infinity);
              let pruned = 0;
              for (const email of uidMap.toSortedArray()) {
                if (email.uid >= lowestFresh && !freshUids.has(email.uid)) {
                  uidMap.delete(email.uid);
                  pruned++;
                }
              }
              if (pruned > 0) console.log('[activateAccount] Dropped %d expunged rows after daemon sync', pruned);

              uidMap.merge(headersWithSource);
              if (freshCache.uidValidity != null) uidMap.checkUidValidity(freshCache.uidValidity);

              // The daemon just did a real IMAP sync and this is a re-read of
              // what it wrote — live truth, not a stale disk placeholder.
              // freshUids IS the whole mailbox exactly when this read (capped
              // at 500) already reaches totalEmails; when it does, lowestFresh
              // is the mailbox's true lowest UID, so the prune loop above
              // already reconciled every uidMap entry against freshUids — no
              // window left unaccounted for. No extra round trip: both counts
              // came from the read this branch already did.
              const daemonSyncComplete = freshCache.emails.length >= (freshCache.totalEmails || freshCache.emails.length);

              commitToStore(uidMap, signal, accountId, useMailStoreRef, serverVerifiedPatch({
                totalEmails: freshCache.totalEmails || freshCache.emails.length,
                cachedCount: freshCache.totalCached ?? freshCache.emails.length,
                hasMoreEmails: !daemonSyncComplete,
                currentPage: Math.ceil(freshCache.emails.length / 200) || 1,
                // freshCache.serverUids is a disk-cached field from some
                // earlier full search — nothing on disk records whether it was
                // complete, so it can never be claimed as proof of absence.
                // When this read already proved the mailbox, freshUids IS the
                // whole mailbox and is the better value; the wider cached set
                // is only worth keeping while completeness is unproven anyway.
                serverUids: freshCache.serverUids && !daemonSyncComplete
                  ? serverUids(freshCache.serverUids, { complete: false })
                  : serverUids(freshUids, { complete: daemonSyncComplete }),
              }));

              // Save an in-memory restore descriptor for this mailbox so the
              // next activation restores instantly. Without this, first-time
              // visits to non-INBOX folders (Spam, Junk, custom folders)
              // stayed on the slow path even after the server populated.
              if (!signal.aborted) {
                try {
                  _saveRestore(_buildRestoreDescriptor(get(), effectiveMailbox));
                } catch (e) {
                  console.warn('[activateAccount] Failed to save restore descriptor after server sync:', e);
                }
              }

              // No saveEmailHeaders here — uidMap holds exactly what the daemon
              // just wrote to the sidecar cache, so re-persisting it is pure
              // write amplification.
            }

            serverTrace.end('daemon-sync-done', { emailCount: freshCache?.emails?.length || 0 });
            // Everything above hangs off `freshCache?.emails?.length > 0`. On a
            // first visit the daemon can report success a moment before its
            // sidecar write lands, so that re-read comes back empty and this
            // activation learns nothing at all — no rows, and no uid set. The
            // list still fills in (loadMoreEmails drains the cache seconds
            // later) but that drain only widens a set nobody ever proved, so
            // the mailbox stays "server unknown" until some later activation
            // happens to re-prove it. Fall through to the IMAP path instead,
            // which is exactly what this activation would have done had the
            // daemon been dead: ask the server directly, and prove it.
            if (freshCache?.emails?.length > 0) return;
          } else {
            // `success:false` alone cannot tell "no internet" from "the server
            // refused" — and this branch called every offline sync a server
            // error, which is the wrong story AND the wrong remedy. The daemon
            // labels the ones it never dialled.
            const offline = syncResult?.offline === true;
            if (offline) useConnectivityStore.getState().setOnline(false);
            if (!signal.aborted) {
              useMailStore.setState({
                connectionStatus: 'error',
                connectionError: offline
                  ? t('svc.activateAccount.noInternetConnectionShowingWhat')
                  : (syncResult?.error || 'The server refused the sync. Nothing in your vault changed.'),
                connectionErrorType: offline ? 'offline' : 'serverError',
                // What the daemon found the failure to be (dns, refused,
                // blocked_or_timeout, tls, auth, throttled): the sidebar
                // notice words it and names the remedy. The text stays for Details.
                connectionErrorCode: offline ? null : (syncResult?.errorCode ?? null),
                loading: false,
                loadingMore: false,
              });
            }
            serverTrace.end(offline ? 'offline' : 'daemon-sync-error', { error: syncResult?.error });
            return;
          }
        } catch (e) {
          console.warn('[activateAccount] Daemon sync failed:', e.message);
          serverTrace.mark('daemon-sync-fallback');
        }
      }

      // ── IMAP fallback (only when daemon is not alive) ──
      const invoke = window.__TAURI__?.core?.invoke;
      if (invoke) {
        try {
          const isOnline = await useConnectivityStore.getState().probe();
          if (signal.aborted) return;
          if (isOnline === false) {
            useMailStore.setState({ connectionStatus: 'error', connectionError: t('svc.activateAccount.noInternetConnectionShowingWhat'), connectionErrorType: 'offline', loading: false, loadingMore: false });
            serverTrace.end('offline');
            return;
          }
        } catch {
          useMailStore.setState({ connectionStatus: 'error', connectionError: t('svc.activateAccount.couldTellWhetherComputerOnline'), connectionErrorType: 'offline', loading: false, loadingMore: false });
          serverTrace.end('connectivity-failed');
          return;
        }
      } else if (!navigator.onLine) {
        useMailStore.setState({ connectionStatus: 'error', connectionError: t('svc.activateAccount.noInternetConnection'), connectionErrorType: 'offline', loading: false, loadingMore: false });
        serverTrace.end('browser-offline');
        return;
      }

      // ── IMAP path ──
      const cachedMeta = await db.getEmailHeadersMeta(accountId, effectiveMailbox);
      if (signal.aborted) return;

      const cachedUidValidity = cachedMeta?.uidValidity;
      const cachedUidNext = cachedMeta?.uidNext;
      const cachedHighestModseq = cachedMeta?.highestModseq;
      const hasCachedSync = cachedUidValidity != null && cachedUidNext != null && uidMap.size > 0;

      let serverEmails;
      let serverTotal;
      let newUidValidity;
      let newUidNext;
      let newHighestModseq;
      // UIDs the delta-sync found gone server-side — the only thing allowed to
      // delete sidecars, since the store is a window onto a larger cache.
      let prunedUids = [];
      const savedEmailIds = get().savedEmailIds;

      if (hasCachedSync) {
        const status = await api.checkMailboxStatus(account, effectiveMailbox);
        if (signal.aborted) return;
        serverTrace.mark('mailbox-status', {
          exists: status.exists,
          uidNext: status.uidNext,
          highestModseq: status.highestModseq ?? null,
        });

        newUidValidity = status.uidValidity;
        newUidNext = status.uidNext;
        newHighestModseq = status.highestModseq ?? null;
        serverTotal = status.exists;

        if (newUidValidity !== cachedUidValidity) {
          console.log('[activateAccount] UIDVALIDITY changed (%d -> %d), full reload', cachedUidValidity, newUidValidity);
          uidMap.invalidate();
          uidMap.checkUidValidity(newUidValidity);
          await db.clearMailboxCache(accountId, effectiveMailbox);
          const serverResult = await api.fetchEmails(account, effectiveMailbox, 1);
          if (signal.aborted) return;
          serverTotal = serverResult.total;
          serverEmails = serverResult.emails.map((email, idx) => ({
            ...email,
            displayIndex: idx,
            isLocal: savedEmailIds.has(vaultKey(accountId, effectiveMailbox, email.uid)),
            source: 'server',
          }));
        } else if (
          newHighestModseq != null && cachedHighestModseq != null &&
          newHighestModseq === cachedHighestModseq &&
          newUidNext === cachedUidNext
        ) {
          console.log('[activateAccount] CONDSTORE: nothing changed');
          useMailStore.setState(serverVerifiedPatch({ totalEmails: serverTotal }));
          get().updateSortedEmails();
          await proveServerUidsIfUnproven(account, effectiveMailbox, serverTotal);
          if (signal.aborted) return;

          if (uidMap.size < serverTotal) {
            useMailStore.setState({ hasMoreEmails: true, totalEmails: serverTotal });
            const _loadMoreTimer = getLoadMoreTimer();
            if (_loadMoreTimer) clearTimeout(_loadMoreTimer);
            setLoadMoreTimer(setTimeout(() => { setLoadMoreTimer(null); get().loadMoreEmails(); }, 500));
          }

          // Descriptor saved on switch-away, not during load

          serverTrace.end('condstore-noop');
          return;
        } else if (newUidNext === cachedUidNext && serverTotal <= (cachedMeta?.totalCached ?? uidMap.size)) {
          useMailStore.setState(serverVerifiedPatch({ totalEmails: serverTotal }));
          get().updateSortedEmails();
          await proveServerUidsIfUnproven(account, effectiveMailbox, serverTotal);
          if (signal.aborted) return;

          if (uidMap.size < serverTotal) {
            useMailStore.setState({ hasMoreEmails: true });
            const _loadMoreTimer = getLoadMoreTimer();
            if (_loadMoreTimer) clearTimeout(_loadMoreTimer);
            setLoadMoreTimer(setTimeout(() => { setLoadMoreTimer(null); get().loadMoreEmails(); }, 500));
          }

          // Descriptor saved on switch-away, not during load

          serverTrace.end('delta-noop');
          return;
        } else {
          console.log('[activateAccount] Delta-sync: something changed');

          if (newHighestModseq != null && cachedHighestModseq != null && newHighestModseq !== cachedHighestModseq) {
            try {
              const changes = await api.fetchChangedFlags(account, effectiveMailbox, cachedHighestModseq);
              if (signal.aborted) return;
              if (changes.length > 0) {
                const changeMap = new Map(changes.map(c => [c.uid, c.flags]));
                for (const [uid, flags] of changeMap) {
                  const existing = uidMap.get(uid);
                  if (existing) {
                    uidMap.set(uid, { ...existing, flags });
                  }
                }
              }
            } catch (e) {
              console.warn('[activateAccount] Flag sync failed, continuing with UID search:', e);
            }
          }

          const serverUidList = await api.searchAllUids(account, effectiveMailbox);
          const foundUids = new Set(serverUidList);
          // Commit the enumeration BEFORE the abort check, gated on the view
          // instead of on this flow. A completed UID SEARCH is a fact about
          // (account, mailbox) — nothing about it goes stale because a newer
          // activation superseded the flow that asked for it. The abort guard
          // exists to stop a superseded flow from painting the wrong mailbox's
          // rows; dropping the uid set with it threw away the only proof of
          // completeness this path ever produces, and no later step re-runs the
          // search: the probe's "unchanged" verdict never re-proves anything,
          // so the mailbox sat on "server unknown" for the rest of the session
          // and the amber local-only state could not appear at all.
          if (useMailStore.getState().activeAccountId === accountId
              && useMailStore.getState().activeMailbox === effectiveMailbox) {
            useMailStore.setState({ serverUids: serverUids(foundUids, { complete: true }) });
          }
          if (signal.aborted) return;

          const existingEmails = uidMap.toSortedArray();
          const storeUidSet = new Set(existingEmails.map(e => e.uid));
          const newUids = cachedUidNext
            ? serverUidList.filter(uid => uid >= cachedUidNext)
            : serverUidList.filter(uid => !storeUidSet.has(uid));

          for (const email of existingEmails) {
            if (!foundUids.has(email.uid)) {
              uidMap.delete(email.uid);
              prunedUids.push(email.uid);
            }
          }

          if (newUids.length > 0) {
            const sortedNewUids = [...newUids].sort((a, b) => b - a);
            const { emails: newHeaders } = await api.fetchHeadersByUids(account, effectiveMailbox, sortedNewUids);
            if (signal.aborted) return;
            const newEmailsWithMeta = newHeaders.map(email => ({
              ...email,
              isLocal: savedEmailIds.has(vaultKey(accountId, effectiveMailbox, email.uid)),
              source: 'server',
            }));
            uidMap.merge(newEmailsWithMeta);
          }

          serverEmails = null;
          serverTotal = status.exists;
        }
      } else {
        console.log('[activateAccount] Fresh fetch: %s mailbox=%s', account.email, effectiveMailbox);
        const serverResult = await api.fetchEmails(account, effectiveMailbox, 1);
        if (signal.aborted) return;
        serverTotal = serverResult.total;

        try {
          const status = await api.checkMailboxStatus(account, effectiveMailbox);
          newUidValidity = status.uidValidity;
          newUidNext = status.uidNext;
          newHighestModseq = status.highestModseq ?? null;
        } catch (e) {
          console.warn('[activateAccount] Could not get mailbox status:', e);
        }

        serverEmails = serverResult.emails.map((email, idx) => ({
          ...email,
          displayIndex: idx,
          isLocal: savedEmailIds.has(vaultKey(accountId, effectiveMailbox, email.uid)),
          source: 'server',
        }));
      }

      if (serverEmails) {
        uidMap.merge(serverEmails);
      }

      if (signal.aborted) return;

      const existingServerUidSet = get().serverUids.uids;
      const sorted = uidMap.toSortedArray();
      const mergedServerUidSet = existingServerUidSet.size > 0
        ? new Set([...existingServerUidSet, ...sorted.map(e => e.uid)])
        : new Set(sorted.map(e => e.uid));

      // True exactly when a page-1 fetch (the UIDVALIDITY-changed or
      // no-cached-sync branch above — serverEmails stays null on the
      // delta-sync path, which already proved this at searchAllUids above)
      // is provably the whole mailbox: sorted matching serverEmails 1:1
      // rules out an earlier local-cache paint (loadLocalEmails' own
      // uidMap.merge) having left unverified rows in the map, and reaching
      // serverTotal means nothing was left on later pages. No extra round
      // trip — both numbers already came out of this fetch.
      const coldFetchProvedComplete = serverEmails != null
        && sorted.length === serverEmails.length
        && serverEmails.length >= serverTotal;

      setLoadEmailsRetried(false);
      commitToStore(uidMap, signal, accountId, useMailStoreRef, serverVerifiedPatch({
        totalEmails: serverTotal,
        hasMoreEmails: sorted.length < serverTotal,
        currentPage: Math.ceil(sorted.length / 200) || 1,
        // A cold page-1 fetch can prove completeness; the delta-sync path
        // already proved it at searchAllUids above, so carry that forward
        // rather than overwriting it with a merge that proves nothing.
        serverUids: serverUids(mergedServerUidSet, {
          complete: serverEmails != null ? coldFetchProvedComplete : get().serverUids.complete,
        }),
      }));
      serverTrace.mark('server-merged', { count: sorted.length, serverTotal });

      // Descriptor saved on switch-away, not during load

      // Read again: the commit above may have carried a local flag write into the uidMap.
      db.saveEmailHeaders(accountId, effectiveMailbox, uidMap.toSortedArray(), serverTotal, {
        uidValidity: newUidValidity,
        uidNext: newUidNext,
        highestModseq: newHighestModseq ?? null,
        serverUids: get().serverUids.uids,
        removedUids: prunedUids,
      }).catch(e => console.warn('[activateAccount] Failed to cache headers:', e));

      if (sorted.length < serverTotal) {
        const _loadMoreTimer = getLoadMoreTimer();
        if (_loadMoreTimer) clearTimeout(_loadMoreTimer);
        setLoadMoreTimer(setTimeout(() => { setLoadMoreTimer(null); get().loadMoreEmails(); }, 500));
      }

      serverTrace.end('done');
    } catch (error) {
      console.error('[activateAccount] Server stream failed:', error);

      let errorType = 'serverError';
      let errorMessage = error.message;
      const oauthState = oauthErrorState(error);

      if (oauthState) {
        ({ errorType, errorMessage } = oauthState);
      } else if (error.message?.includes('authenticated but not connected') || error.message?.includes('Command Error. 12')) {
        errorType = 'outlookOAuth';
        errorMessage = 'Microsoft IMAP connection failed. This is a known Microsoft server issue affecting personal Outlook.com accounts with OAuth2. See FAQ for details.';
      } else if (error.message?.includes('XOAUTH2 auth failed')) {
        errorType = 'oauthExpired';
        const { oauthSignInFailedMessage } = await import('../graphConfig');
        errorMessage = oauthSignInFailedMessage(account);
      } else if (error.message?.includes('password') || error.message?.includes('authentication') || error.message?.includes('No password') || error.message?.includes('Login failed') || error.message?.includes('auth failed')) {
        errorType = 'passwordMissing';
        errorMessage = 'Authentication failed. Please check your password in Settings.';
      } else if (error.message?.includes('network') || error.message?.includes('timeout') || error.message?.includes('ENOTFOUND') || error.message?.includes('ECONNREFUSED') || error.message?.includes('Server unreachable')) {
        errorType = 'offline';
        errorMessage = error.message;
      }

      if (!signal.aborted) {
        useMailStore.setState({
          connectionStatus: 'error',
          connectionError: errorMessage,
          connectionErrorType: errorType,
          connectionErrorCode: null,
        });
        get().updateSortedEmails();

        const noRetry = errorType === 'passwordMissing' || errorType === 'oauthExpired' || errorType === 'outlookOAuth';
        if (!noRetry) {
          _scheduleNetworkRetry(useMailStoreRef);
        }
      }
      serverTrace.end('error', { message: error.message });
    } finally {
      if (!signal.aborted) useMailStore.setState({ loading: false, loadingMore: false, restoring: false });
    }
  };

  const loadingGuard = setTimeout(() => {
    if (get().activeAccountId === accountId && get().loading) {
      console.warn('[activateAccount] Loading timeout — clearing stuck state after 20s');
      const hasEmails = get().emails.length > 0;
      useMailStore.setState({
        loading: false,
        loadingMore: false,
        restoring: false,
        ...(!hasEmails ? {
          connectionStatus: 'error',
          connectionError: t('svc.activateAccount.loadingTimedOutTapRefresh'),
          connectionErrorType: 'timeout',
        } : {}),
      });
    }
  }, 20000);

  try {
    await (localFolder
      ? loadLocalFolder(accountId, resolvedMailbox, { isCurrent: () => !signal.aborted })
      : Promise.all([loadLocalEmails(), loadServerEmails()]));

    if (!signal.aborted && get().activeAccountId === accountId) {
      get().loadSentHeaders(accountId);

      if (serverMailboxesPromise) {
        await serverMailboxesPromise;
      }
    }
  } finally {
    clearTimeout(loadingGuard);
  }

  // Clear restoring flag — disk hydration and/or server sync is complete
  if (get().restoring) {
    useMailStore.setState({ restoring: false });
  }

  // Post-sync: if this account's IMAP host recently changed, check whether the
  // new server is near-empty vs. our local Maildir and offer to restore.
  // Fire-and-forget — must never block or break activation. Skip background
  // refreshes (the foreground pass already covers it) and re-resolve the
  // account from the store so previousImapHost (stamped at saveAccount) is
  // present even if the closure's copy predates the host change.
  if (!isBackgroundRefresh && !signal.aborted && get().activeAccountId === accountId) {
    const detectAccount = get().accounts.find(a => a.id === accountId) || account;
    Promise.resolve().then(() => checkRestoreNeeded(detectAccount)).catch(() => {});
    // Unread badges for the folders that are not open — fire-and-forget,
    // throttled inside, never allowed to break activation.
    refreshFolderStatus(detectAccount, get().mailboxes, get().activeMailbox)
      .catch(e => console.warn('[folderStatus] STATUS sweep failed:', e));
    refreshActivityForSmart(accountId, get().mailboxes);
    // The addresses this account can send as, once per daemon run, well after
    // this first paint and sync. Fire-and-forget; the daemon reads at
    // background QoS.
    import('../aliases').then(m => m.scheduleAliasRefresh(detectAccount)).catch(() => {});
  }

  activationTrace.end('done', { emailCount: get().emails.length });
}


// ── init workflow ──

export async function init() {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  const set = (s) => useMailStore.setState(typeof s === 'function' ? s(get()) : s);

  try {
    console.log('[init] Starting db.initDB...');
    await db.initDB();
    console.log('[init] db.initDB done, getting accounts...');
    const accounts = await db.getAccounts();
    console.log('[init] Got', accounts.length, 'accounts');
    await adoptGraphFolderKeys(accounts);
    useMailStore.setState({ accounts });
    // Every account's local folders, not only the ones opened this session: a
    // search or saved-view hit can come from any account, and an account with
    // no known list reads as "server folder" to every guard.
    for (const a of accounts) loadLocalFolders(a.id);

    if (accounts.length > 0) {
      await db.ensureAccountsInFile(accounts);
      const { hiddenAccounts } = useSettingsStore.getState();
      const { activeAccountId: currentActiveId } = get();

      const currentIsValid = currentActiveId && accounts.some(a => a.id === currentActiveId) && !hiddenAccounts[currentActiveId];
      const firstVisible = currentIsValid
        ? accounts.find(a => a.id === currentActiveId)
        : (accounts.find(a => !hiddenAccounts[a.id]) || accounts[0]);

      if (!firstVisible) {
        useMailStore.setState({ loading: false });
        return;
      }

      const hasCredentials = firstVisible.password || (firstVisible.authType === 'oauth2' && firstVisible.oauth2AccessToken);

      if (!get().unifiedInbox && !hasCredentials) {
        console.log('[init] Credentials not available for', firstVisible.email);
        useMailStore.setState({
          loading: false,
          connectionError: t('svc.activateAccount.passwordFoundClickRetryRe'),
          connectionErrorType: 'passwordMissing'
        });
        const cachedMailboxEntry = await db.getCachedMailboxEntry(firstVisible.id);
        if (cachedMailboxEntry?.mailboxes) {
          useMailStore.setState({ mailboxes: cachedMailboxEntry.mailboxes, mailboxesFetchedAt: cachedMailboxEntry.fetchedAt });
        }
      } else if (!get().unifiedInbox && currentActiveId === firstVisible.id) {
        const { emails: currentEmails, loading: currentLoading, sortedEmails: currentSorted } = get();
        console.log('[init] Account already active: emails=%d, sortedEmails=%d, loading=%s', currentEmails.length, currentSorted.length, currentLoading);
        if (currentEmails.length === 0) {
          // Quick-load set account active but didn't hydrate — force activation
          console.log('[init] No emails hydrated — forcing activateAccount');
          const lastMailbox = useSettingsStore.getState().getLastMailbox(firstVisible.id);
          await openFolder(firstVisible.id, lastMailbox || 'INBOX');
        } else if (currentLoading) {
          // Loading stuck with emails present — clear the flag
          console.warn('[init] Loading stuck with %d emails — forcing loading=false', currentEmails.length);
          useMailStore.setState({ loading: false });
          if (currentSorted.length === 0) get().updateSortedEmails();
        }
      } else if (!get().unifiedInbox) {
        const lastMailbox = useSettingsStore.getState().getLastMailbox(firstVisible.id);
        await openFolder(firstVisible.id, lastMailbox || 'INBOX');
      }
    }

    // Every visible account's aliases, not just the one opened: All inboxes
    // and compose's From row show them all. The daemon spaces them out, once per run.
    if (accounts.length > 0) {
      const { hiddenAccounts } = useSettingsStore.getState();
      const visible = accounts.filter(a => !hiddenAccounts?.[a.id]);
      import('../aliases').then(m => m.scheduleAliasRefreshAll(visible)).catch(() => {});
    }

    get()._prewarmAccountCaches()
      .catch(() => {})
      .then(() => {
        const schedulePrefetch = () => get()._prefetchAllMailboxes({ limit: MAILBOX_PREFETCH_LIMIT }).catch(() => {});
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
          window.requestIdleCallback(() => setTimeout(schedulePrefetch, 5000), { timeout: 15000 });
        } else {
          setTimeout(schedulePrefetch, 15000);
        }
      });
  } catch (error) {
    console.error('Failed to initialize:', error);
    // Raw backend text is a detail, not the message — see utils/connectionError.js.
    useMailStore.setState({ error: describeConnectionError(error).message, loading: false });
  }
}


// ── setActiveAccount workflow ──

export async function setActiveAccount(accountId) {
  const lastMailbox = useSettingsStore.getState().getLastMailbox(accountId);
  // A remembered folder is opened the way clicking it would open it — see
  // openFolder for why an account switch still usually takes the plain path.
  await openFolder(accountId, lastMailbox || 'INBOX');
}


// ── Expose helpers for the loadUnifiedInbox workflow ──
export { fetchAccountMailboxes, shouldUseFreshMailboxCache, isSuspiciousEmptyMailboxResult, MAILBOX_PREFETCH_LIMIT };
