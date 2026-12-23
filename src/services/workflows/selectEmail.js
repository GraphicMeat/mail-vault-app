// ── selectEmail workflow — email selection and prefetch ──

import * as db from '../db';
import * as api from '../api';
import { useSettingsStore } from '../../stores/settingsStore';
import { hasRealAttachments, hydrateInlineImages } from '../attachmentUtils';
import { isGraphAccount, graphMessageToEmail } from '../graphConfig';
import { getGraphMessageId, resolveGraphMessageId } from '../cacheManager';
import { requireUnifiedContext, bodyMatchesHeader, spansMailboxes, selectionKey, _parseSelKey, resolveEmailLocation, sameMessage, vaultKey } from '../../stores/slices/unifiedHelpers';
import { _shouldPrefetch, getCacheCurrentSizeMB } from '../../stores/slices/cacheSlice';
import { applyFlagToTargets, applyServerRemoval, keyAfterUndo } from './messageMutations';
import { resolvePool } from '../../stores/messageRows';
import { decodeImapUtf7 } from '../../utils/imapUtf7';
import { probeServerCopy } from './probeServerCopy';
import { isLocalMailbox } from './mailboxTree';
import { readIndexSnippets } from '../indexSnippet';
import { t } from '../../i18n/index.js';
import { insightsBodyMatchesHeader } from '../../utils/insights/messageIdentity';
import { stopThreadReadTimer, cancelThreadReadTimers } from './threadReadTimer';

// Module-level mark-as-read timer, and the message it is counting down for
// (`accountId-mailbox-uid`, the flag core's target key).
let _markAsReadTimer = null;
let _markAsReadStore = null;
let _markAsReadTarget = null;

function _clearPendingMarkRead() {
  if (_markAsReadTimer) clearTimeout(_markAsReadTimer);
  _markAsReadTimer = null;
  _markAsReadTarget = null;
  _markAsReadStore?.setState({ markReadProgress: null });
  _markAsReadStore = null;
}

// The user set this message's read state by hand while its countdown ran. The
// countdown is "mark it read unless you say otherwise", and they just did:
// marking it unread and watching it turn read three seconds later undid them.
// The thread reader's countdowns carry the same key, so they stop the same way.
export function cancelPendingMarkRead(targetKeys) {
  if (_markAsReadTarget && targetKeys.has(_markAsReadTarget)) _clearPendingMarkRead();
  for (const key of targetKeys) stopThreadReadTimer(key);
}

let _insightsSelectionGeneration = 0;
export function getSelectionGeneration() { return _insightsSelectionGeneration; }
// `keepThreadTimers`: the open thread stays open (its own row clicked again).
// Read off an optional object because this is also handed out as a callback.
export function cancelSelection(opts) {
  _insightsSelectionGeneration += 1;
  _clearPendingMarkRead();
  if (!opts?.keepThreadTimers) cancelThreadReadTimers();
}
export const cancelInsightsSelection = cancelSelection;


// ── vault read, verified against the row it was read for ──
//
// The vault Maildir is keyed (accountId, mailbox, uid) and carries no
// UIDVALIDITY stamp, so a uid it archived under one generation of a mailbox
// names a different message once the server reissues its UID space — a
// change-server migration, or a reissue the server does on its own. The read
// still lands on a real message, so nothing errors and nothing looks wrong:
// the viewer renders that message whole, header included, under the row the
// user clicked.
//
// A Message-ID that contradicts the row's is proof the copy is not this
// message. Missing on either side proves nothing, so it is allowed through —
// same contract as useChatBodyLoader, which has guarded its own vault read
// since the thread-view instance of this bug.
async function _readVerifiedLocal(accountId, mailbox, uid, headerRow, matchesHeader = bodyMatchesHeader) {
  const localEmail = await db.getLocalEmailLight(accountId, mailbox, uid);
  if (localEmail && !matchesHeader(headerRow, localEmail)) {
    console.warn('[selectEmail] Vault copy belongs to another message — discarding', {
      accountId, mailbox, uid,
      rowMessageId: headerRow?.messageId,
      vaultMessageId: localEmail?.messageId || localEmail?.message_id,
    });
    return undefined;
  }
  return localEmail;
}


// ── auto mark-as-read on open ──
//
// Runs for every path that opens a message, including the in-memory cache hit —
// that one used to skip it, so an email marked unread stayed unread forever
// once its body was cached, and the action bar kept offering "Mark read".
// Returns the email with \Seen applied when it marked right away, so the
// caller's copy matches what the list now holds.
//
// The mark is the one flag core's (applyFlagToTargets, not undoable): every row
// showing the message changes first, then the vault copy, the journal and the
// server, so a refusal leaves the message read and the op queued for replayOps
// instead of a bold row nobody will ever finish. `serverless` is a message no
// server holds a copy of (a vault-only read, a row the server has lost): the
// core writes its vault copy and journals nothing. `named` is a vault copy whose
// folder the caller knows without a row (the Insights reader). `graphId` is the
// Graph message id the open already resolved, so the write does not look it up
// again.
//
// This settles once the rows have painted (`detachTail`): the journal, the token
// check and the server run behind it, so the body is not held for them.
async function _autoMarkRead(useMailStore, { email, accountId, mailbox, uid, account, row = null, serverless = false, named = false, graphId = null, isCurrent = () => true }) {
  const { markAsReadMode, markAsReadDelay } = useSettingsStore.getState();
  if (markAsReadMode === 'manual' || email?.flags?.includes('\\Seen')) return email;

  // Generation invalidation covers the normal selectEmail path, but closing
  // or changing the reader can happen while a body fetch or server flag write
  // is awaiting. Capture the exact reader view here as a second fence so a
  // delayed callback cannot mark a same-UID message from another account or
  // folder, or repaint a reader that has already been replaced.
  const opened = useMailStore.getState();
  const openedSelectionId = opened.selectedEmailId;
  const selectionIsCurrent = () => {
    const current = useMailStore.getState();
    return openedSelectionId != null
      && current.selectedEmailId === openedSelectionId
      && current.activeAccountId === opened.activeAccountId
      && current.activeMailbox === opened.activeMailbox
      && current.mailboxScope === opened.mailboxScope;
  };
  const stillCurrent = () => isCurrent() && selectionIsCurrent();

  // The fence is for the WRITE: nothing is marked for a reader that has moved
  // on. Once the write is made, every row showing this message has to say so,
  // whatever the reader did during the round trip — the next message, the close
  // button, a thread. The flag core matches rows by account, folder and uid and
  // touches the open copy only when it is this message.
  const doMark = async () => {
    if (!stillCurrent()) return;
    try {
      // With the unread filter on, this row has just stopped matching it. Hold
      // it on screen for the rest of the filter session: a message that
      // vanishes a beat after you open it reads as the list losing mail. Keyed
      // the way the list keys its rows, off the row itself.
      const now = useMailStore.getState();
      const shown = resolvePool(now).find(e => sameMessage(e, { accountId, mailbox, uid }, now));
      if (shown) now.keepVisibleWhileUnreadFiltered([selectionKey(shown, now)]);
      // A vault-only folder (an MBOX import kept on this computer) has no
      // server copy to mark: the core sees that from the folder itself.
      await applyFlagToTargets(
        [{ account, accountId, mailbox, uid, emailObj: row || shown || null, serverless, named, graphId }],
        '\\Seen', true, { undoable: false, detachTail: true },
      );
    } catch (e) {
      console.warn('[selectEmail] Mark as read failed:', e);
    }
  };

  if (markAsReadMode === 'delay') {
    _clearPendingMarkRead();
    const startedAt = Date.now();
    const delay = (markAsReadDelay || 3) * 1000;
    _markAsReadStore = useMailStore;
    _markAsReadTarget = `${accountId}-${mailbox}-${uid}`;
    useMailStore.setState({ markReadProgress: { startedAt, endsAt: startedAt + delay } });
    _markAsReadTimer = setTimeout(() => {
      _markAsReadTimer = null;
      _markAsReadTarget = null;
      useMailStore.setState({ markReadProgress: null });
      _markAsReadStore = null;
      void doMark();
    }, delay);
    return email;
  }

  await doMark();
  return { ...email, flags: [...(email.flags || []), '\\Seen'] };
}


// ── _prefetchAdjacentEmails workflow ──

export async function _prefetchAdjacentEmails(currentUid) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const { sortedEmails, activeAccountId, activeMailbox, emailCache } = get();
  const isUnified = spansMailboxes(get());
  const cacheLimitMB = useSettingsStore.getState().cacheLimitMB;

  if (!_shouldPrefetch()) {
    console.log('[prefetch] Skipping — cache pressure: %.0fMB', getCacheCurrentSizeMB());
    return;
  }

  const currentIndex = sortedEmails.findIndex(e => e.uid === currentUid);
  if (currentIndex < 0) return;

  for (let i = 1; i <= 3; i++) {
    // The user moved on — every remaining fetch here is for a row nobody is
    // looking at, and each one still costs a pool permit and a round trip.
    // Compare on the uid the key names, never on the key's shape: it is a bare
    // uid in one folder's list and `accountId:mailbox:uid` in a spanning one,
    // and a guard that rebuilt the shape by hand never matched either.
    if (_parseSelKey(get().selectedEmailId).uid !== currentUid) return;

    const nextEmail = sortedEmails[currentIndex + i];
    if (!nextEmail) break;

    const prefetchAccountId = (isUnified && nextEmail._accountId) ? nextEmail._accountId : activeAccountId;
    // The row's own folder, not the literal 'INBOX' this used to assume: a
    // spanning view also spans Sent, Archive and every unified folder, and a
    // uid fetched from the wrong mailbox is either another message or an
    // absence the server reports honestly — the exact false "no longer in
    // INBOX" the prune below would then act on. Same rule as
    // resolveEmailLocation: an untagged row stays unresolved rather than
    // guessing a folder, because here the guess costs a cache row.
    const prefetchMailbox = isUnified ? nextEmail._mailbox : activeMailbox;
    if (!prefetchMailbox) continue;
    // Same wait as the click: a row an undo put back is fetched by its new uid.
    let uid = keyAfterUndo(get, nextEmail.uid, prefetchAccountId, prefetchMailbox);
    if (uid instanceof Promise) uid = await uid;
    const cacheKey = `${prefetchAccountId}-${prefetchMailbox}-${uid}`;
    if (emailCache.has(cacheKey)) continue;

    try {
      const localEmail = await _readVerifiedLocal(prefetchAccountId, prefetchMailbox, uid, nextEmail);
      if (localEmail && localEmail.html !== undefined) {
        get().addToCache(cacheKey, localEmail, cacheLimitMB, { prefetch: true });
        continue;
      }

      // A vault-only folder has no server to prefetch from.
      if (isLocalMailbox(get().localFolders, prefetchAccountId, prefetchMailbox)) continue;
      const account = get().accounts.find(a => a.id === prefetchAccountId);
      if (!account) break;

      if (isGraphAccount(account)) {
        // No relist here: a prefetch is speculative, and a miss just means the
        // body loads on click instead.
        const graphId = nextEmail._graphId || getGraphMessageId(prefetchAccountId, prefetchMailbox, uid);
        if (!graphId) continue;
        const graphMsg = await api.graphGetMessage(account, graphId);
        const email = graphMessageToEmail(graphMsg, uid);
        get().addToCache(cacheKey, email, cacheLimitMB, { prefetch: true });
      } else {
        const email = await api.fetchEmailLight(account, uid, prefetchMailbox, prefetchAccountId, { background: true });
        get().addToCache(cacheKey, email, cacheLimitMB, { prefetch: true });
      }
    } catch (e) {
      // A prefetch proves the same thing a click does, and it gets there
      // first: the 2026-09-21 report's row answered "gone" to a background
      // fetch eight minutes before the user ever clicked it, and that answer
      // was dropped here — so the row stayed, and the failure was the user's
      // to find. Only a PROVEN absence prunes (see uid_still_present); every
      // other failure is speculative work that failed and stops the run.
      if (e?.messageGone) {
        try {
          await applyServerRemoval(uid, {
            accountId: prefetchAccountId, mailbox: prefetchMailbox,
            isUnified, skipRefresh: true, clearSelection: false,
          });
        } catch (pruneError) {
          console.warn('[prefetch] Could not prune the vanished row:', pruneError);
        }
        continue;
      }
      break;
    }
  }
}


// The list row the open message came from — in ITS folder. The INBOX list
// merges the account's Sent copies in (`sentEmails`), and INBOX has its own
// message under a merged copy's uid; looking the row up by bare uid handed
// that one back: its flags painted the Sent copy's viewer, and its Message-ID
// made the Sent copy's own vault file look like another message's.
function _rowOf(state, accountId, mailbox, uid, clickedRow = null) {
  const belongsToSelection = row => sameMessage(row, { accountId, mailbox, uid }, state);
  if (belongsToSelection(clickedRow)) return clickedRow;

  const pool = [...(state.emails || []), ...(state.sortedEmails || []), ...(state.localEmails || []), ...(state.sentEmails || [])];
  return pool.find(belongsToSelection);
}


// Insights provides a header outside the active list window. Keep the explicit
// path separate from ordinary list resolution, and verify every body before it
// reaches the reader. Nothing here changes the account, folder or mail arrays.
// Show the search index's stored snippet, marked `_bodyLoading`, while a body
// downloads. Never waited on, and only while this open is still in flight
// with nothing shown, so the body (or its error) always wins and a late
// snippet or a switched selection is dropped. `_bodyLoading` is what keeps it
// out of replies, forwards and quick replies (replyTarget.withoutSnippet).
function _snippetWhileLoading({ get, publish, selectedEmailId, accountId, mailbox, row, build }) {
  readIndexSnippets(accountId, mailbox, [row]).then(snippets => {
    const text = snippets.get(row.uid);
    const s = get();
    if (!text || s.selectedEmailId !== selectedEmailId || !s.loadingEmail || s.selectedEmail) return;
    publish({ selectedEmail: build(text), loadingEmail: false });
  });
}

async function _selectExplicitEmail(uid, source, mailboxOverride, location) {
  cancelInsightsSelection();
  const generation = _insightsSelectionGeneration;
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  const openedView = get();
  let shown = false;
  // Closed meanwhile (deleted, moved, snoozed): what still arrives is nobody's.
  const isCurrent = () => generation === _insightsSelectionGeneration
    && !(shown && get().selectedEmailId == null)
    && get().activeAccountId === openedView.activeAccountId
    && get().activeMailbox === openedView.activeMailbox
    && get().mailboxScope === openedView.mailboxScope;
  const { accountId, mailbox, header } = location || {};
  const account = get().accounts.find(a => a.id === accountId);
  if (!account || !Number.isInteger(uid) || uid <= 0 || uid !== location.uid || !mailbox || mailbox === 'UNIFIED'
      || (mailboxOverride && mailboxOverride !== mailbox) || header?.uid !== uid
      || header?._accountId !== accountId || header?._mailbox !== mailbox) {
    throw new Error(t('errors.unresolvedUnifiedRow', { key: String(uid) }));
  }
  if (!isCurrent()) return false;
  const localOnly = source === 'local-only';
  const cacheKey = `${accountId}-${mailbox}-${uid}`;
  const cacheLimitMB = useSettingsStore.getState().cacheLimitMB;
  const selectedEmailId = header._insightsReadOnly ? `${accountId}:${mailbox}:${uid}` : selectionKey(header, get());
  const stamp = email => ({ ...header, ...email, uid, _accountId: accountId, _mailbox: mailbox,
    _origin: header._origin ?? header.origin ?? null, serverDeleted: !!header.serverDeleted,
    serverAbsent: !!header.serverAbsent, _insightsReadOnly: !!header._insightsReadOnly,
    _insightsNoServerActions: !!header._insightsNoServerActions,
    isArchived: header.isArchived ?? header.source === 'vault',
  });
  const publish = patch => { if (isCurrent()) useMailStore.setState(patch); };
  publish({ selectedThread: null, selectedEmailId, selectedEmail: null, loadingEmail: true, readerAnchor: null,
    selectedEmailSource: source, lastSelectedAccountId: accountId, error: null });
  shown = true;
  try {
    if (!localOnly && header.uidValidity != null) {
      const meta = await db.getEmailHeadersMeta(accountId, mailbox);
      if (!isCurrent()) return false;
      if (meta?.uidValidity != null && Number(meta.uidValidity) !== Number(header.uidValidity)) {
        throw new Error(t('insights.messageChanged'));
      }
    }
    let email = localOnly ? null : get().getFromCache(cacheKey);
    if (email && !insightsBodyMatchesHeader(header, email)) email = null;
    let actualSource = source;
    if (!email) {
      email = await _readVerifiedLocal(accountId, mailbox, uid, header, insightsBodyMatchesHeader);
      if (!isCurrent()) return false;
      if (email) actualSource = localOnly ? 'local-only' : 'local';
    }
    const freshAccount = account;
    let graphId = null;
    if (!email) {
      if (localOnly) throw new Error(t('insights.messageUnavailable'));
      _snippetWhileLoading({ get, publish, selectedEmailId, accountId, mailbox, row: header,
        build: text => stamp({ text, _bodyLoading: true }) });
      if (isGraphAccount(freshAccount)) {
        graphId = await resolveGraphMessageId(accountId, mailbox, uid, { row: header, account: freshAccount });
        if (!isCurrent()) return false;
        if (!graphId) throw new Error(t('insights.messageUnavailable'));
        const graphMsg = await api.graphGetMessage(freshAccount, graphId);
        email = graphMessageToEmail(graphMsg, uid);
      } else {
        email = await api.fetchEmailLight(freshAccount, uid, mailbox, accountId);
      }
      if (!isCurrent()) return false;
      actualSource = 'server';
    }
    if (!email || (email.uid != null && Number(email.uid) !== uid) || !insightsBodyMatchesHeader(header, email)) {
      throw new Error(t('insights.messageChanged'));
    }
    if (graphId && isCurrent()) {
      api.graphCacheMime(freshAccount, graphId, mailbox, uid)
        .catch(error => console.warn('[selectEmail] Background MIME cache failed:', error));
    }
    email = await hydrateInlineImages(email, accountId, mailbox);
    if (!isCurrent()) return false;
    // The body cache is shared with ordinary mailbox readers; view-owned
    // restrictions belong only on the selected copy.
    get().addToCache(cacheKey, email, cacheLimitMB);
    if (!header._insightsReadOnly && Array.isArray(header.flags)) email = { ...email, flags: header.flags };
    email = stamp(email);
    publish({ selectedEmail: email, selectedEmailSource: actualSource, loadingEmail: false });
    // Scoped flag writes remain the existing behavior of actually opening a
    // message. Delayed marks are cancelled when the Insights detail closes.
    email = await _autoMarkRead(useMailStore, {
      email, accountId, mailbox, uid, isCurrent,
      // The account the body was read for; a Graph message resolves its id
      // from the header row's own `_graphId` first.
      account: freshAccount, row: header,
      // A note or a vault-only copy has no server to write to; its folder is
      // named by the vault itself, so the vault copy needs no row to prove it.
      serverless: localOnly || !!header._insightsNoServerActions,
      named: localOnly || !!header._insightsNoServerActions,
    });
    if (!isCurrent()) return false;
    publish({ selectedEmail: stamp(email), loadingEmail: false });
    return true;
  } catch (error) {
    if (!isCurrent()) return false;
    publish({ selectedEmail: stamp({ ...header, _bodyError: error.message || String(error), _bodyGone: error?.messageGone === true }),
      selectedEmailSource: 'header-only', error: error.message || String(error), loadingEmail: false });
    throw error;
  } finally {
    publish({ loadingEmail: false });
  }
}

// Track A's two proven-transient body-fetch failures: the daemon's own
// BODY_FETCH_TIMEOUT ("Timed out after 45s fetching message UID ...",
// src-daemon/src/handlers/imap.rs) and a pooled session the server had
// already dropped ("... failed: connection lost", src-core/src/imap/pool.rs
// is_connection_lost). Both proved nothing about the message itself, so one
// quiet retry is worth it before showing the user an error. A gone uid throws
// MessageGoneError instead of either of these messages, so it never matches
// here — retrying it would only re-ask a question the server already
// answered (see AccountPipeline's own gone-uid fix, same root cause).
function _isRetryableBodyFetchError(error) {
  const msg = String(error?.message || error || '').toLowerCase();
  return msg.includes('timed out') || msg.includes('timeout') || msg.includes('connection lost') || msg.includes('e_conn_lost');
}

// ── selectEmail workflow ──

export async function selectEmail(uid, source = 'server', mailboxOverride = null, locationOverride = null, clickedRow = null) {
  if (locationOverride) return _selectExplicitEmail(uid, source, mailboxOverride, locationOverride);
  cancelInsightsSelection();
  const generation = _insightsSelectionGeneration;
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  const openedView = get();
  let shown = false;
  // Closed meanwhile (deleted, moved, snoozed): what still arrives is nobody's.
  const isCurrent = () => generation === _insightsSelectionGeneration
    && !(shown && get().selectedEmailId == null)
    && get().activeAccountId === openedView.activeAccountId
    && get().activeMailbox === openedView.activeMailbox
    && get().mailboxScope === openedView.mailboxScope;
  const publish = patch => { if (isCurrent()) useMailStore.setState(patch); };
  if (!isCurrent()) return;

  const state = get();
  const isUnified = spansMailboxes(state);
  // A spanning view's key must name its account and folder. Guessing the
  // active account here is what aimed reply, mark-unread and delete at a
  // stranger's message under the same uid — the delete side was closed in
  // Phase 1 (requireUnifiedContext); this closes the viewer's. Loaded-list
  // resolution (the common case) and the account:mailbox:uid fallback (a
  // search hit outside the loaded window) are the same ladder delete already
  // climbs, so it is shared here rather than reimplemented.
  let unified = null;
  if (isUnified) {
    try {
      unified = requireUnifiedContext(uid, state);
    } catch (error) {
      publish({ loadingEmail: false, selectedEmail: null, selectedThread: null, error: error.message });
      return;
    }
  }

  // A single folder's list can still hand over another folder's or another
  // account's message: a merged Sent copy, or a search or saved-View hit. The
  // explorer sends its full selection key, a row click the bare uid plus the
  // row, and both name the message's own place. Only a bare uid with nothing
  // behind it is the view's. Taking the view's account for a View row of
  // another account fetched, marked and repainted a message the View never
  // showed.
  const own = isUnified ? null : _parseSelKey(uid);
  const rowLoc = isUnified ? null : resolveEmailLocation(clickedRow, state);
  const accountId = unified?.accountId || own?.accountId || rowLoc?.accountId || state.activeAccountId;
  const rawMailbox = mailboxOverride || unified?.mailbox || own?.mailbox || rowLoc?.mailbox || state.activeMailbox;
  const mailbox = rawMailbox === 'UNIFIED' ? 'INBOX' : rawMailbox;
  // The uid the server knows. In a spanning view the argument is a whole
  // selection key ("acct:INBOX:7") — App.jsx's j/k step() sends exactly that —
  // and everything below addresses a message by number inside one (account,
  // mailbox): the row lookup, the cache key, the fetch, the flag write. Same
  // rule and same name as deleteEmailFromServer. Only the refusal above wants
  // the key itself, and it has already run.
  let realUid = unified?.uid ?? own?.uid ?? uid;
  // A row an undo just put back still carries the uid the delete retired
  // until its MOVE answers; fetched now, the server proves it "gone" and the
  // row is pruned. Wait for the undo and open the uid it came back under.
  realUid = keyAfterUndo(get, realUid, accountId, mailbox);
  if (realUid instanceof Promise) {
    realUid = await realUid;
    if (!isCurrent()) return;
  }
  // A draft the user wrote here reopens in compose, not the viewer — before
  // any server work below, because continuing a local draft needs no server
  // at all. The index read that proves provenance is gated on the flag the
  // autosave writes (bare 'draft'; an IMAP draft carries '\Draft'), so
  // opening an ordinary message costs nothing extra. Imported here rather than
  // at the top for the same reason mailStore is: localDrafts reaches back into
  // the store this workflow is reached FROM.
  const selectedRow = () => _rowOf(get(), accountId, mailbox, realUid, clickedRow);
  const clickedHeader = selectedRow();
  if (clickedHeader?.draftId || clickedHeader?.flags?.includes('draft')) {
    const { openLocalDraft } = await import('../localDrafts');
    if (!isCurrent()) return;
    if (await openLocalDraft(accountId, mailbox, realUid, clickedHeader?.draftId)) return;
    if (!isCurrent()) return;
  }

  const account = unified?.account || state.accounts.find(a => a.id === accountId);
  const cacheKey = `${accountId}-${mailbox}-${realUid}`;
  const cacheLimitMB = useSettingsStore.getState().cacheLimitMB;

  // Cancel any pending delayed mark-as-read from previous email
  _clearPendingMarkRead();

  // Which account and folder a message came from is not recoverable from the
  // message: a body fetched from the server carries neither, so reply/forward
  // had to guess, and the viewer's mark-unread wrote against the folder on
  // screen — INBOX's own message under a merged Sent copy's uid. Stamp both
  // here, where they are already resolved.
  //
  // Same reasoning for listId/listUnsubscribe/precedence: the header sync row
  // (EmailHeader, src-core/src/imap/mod.rs) carries them, but the light body
  // fetch that fills every branch below (LightFullEmail / graphMessageToEmail)
  // never asked for them — they are dropped entirely, not just re-requested.
  // Without this, QuickReplyChips' suppression (isAutomatedThread,
  // src/utils/quickReplies.js) never sees these fields on a freshly opened
  // message, silently disabling it for the exact mail it exists to catch.
  // `_selectExplicitEmail`'s own `stamp` already does this merge for the
  // Insights path (`{ ...header, ...email }`); every branch through here
  // (selectEmail's ordinary click-to-open) went through withAccount with no
  // equivalent, so this is applied here instead of at each of its four
  // call sites.
  const withAccount = (e) => {
    if (!e) return e;
    const row = selectedRow();
    return {
      ...e,
      _accountId: e._accountId || accountId,
      _mailbox: e._mailbox || mailbox,
      listId: e.listId ?? row?.listId,
      listUnsubscribe: e.listUnsubscribe ?? row?.listUnsubscribe,
      listUnsubscribePost: e.listUnsubscribePost ?? row?.listUnsubscribePost,
      precedence: e.precedence ?? row?.precedence,
      // Same gap: the SPF/DKIM shield (SenderVerificationBadge) reads these.
      authenticationResults: e.authenticationResults ?? row?.authenticationResults,
      dkimSignature: e.dkimSignature ?? row?.dkimSignature,
      returnPath: e.returnPath ?? row?.returnPath,
      // The subject line's shields read the verdicts the list painted on the
      // row; a body read carries none of its own.
      _senderAlert: e._senderAlert ?? row?._senderAlert,
      _replyToMismatch: e._replyToMismatch ?? row?._replyToMismatch,
      _linkAlert: e._linkAlert ?? row?._linkAlert,
      _trackerInfo: e._trackerInfo ?? row?._trackerInfo,
      // Native provenance of the row that was clicked, never a later one under
      // the same key: delete everywhere from the reader proves the message by
      // it. Without it the proof named no identity, the purge took the list
      // row for a replacement and left it on screen while the daemon deleted it.
      _nativeIdentity: e._nativeIdentity ?? clickedHeader?._nativeIdentity,
      _graphId: e._graphId ?? clickedHeader?._graphId,
      _jmapId: e._jmapId ?? clickedHeader?._jmapId,
    };
  };

  // Through the helper the ROWS use: `selectionKey`, not `rowKey`. A single
  // folder's list keys by bare uid — except for a row it merged in from
  // another folder (your own reply, pulled into the INBOX list from Sent),
  // which gets the full key. `rowKey` gave that row a bare uid, so it never
  // compared equal to what EmailList drew it with and the open message showed
  // as unselected. selectThread has written this key since the merged-Sent-row
  // fix; this is the click path agreeing with it.
  const selectedEmailId = selectionKey({ _accountId: accountId, _mailbox: mailbox, uid: realUid }, get());
  publish({ selectedThread: null, selectedEmailId, loadingEmail: true, selectedEmail: null, selectedEmailSource: source, lastSelectedAccountId: accountId });
  shown = true;

  try {
    let email;
    let actualSource = source;

    // 1. Check in-memory cache first
    let cachedEmail = get().getFromCache(cacheKey);
    if (cachedEmail && !bodyMatchesHeader(selectedRow(), cachedEmail)) cachedEmail = null;
    if (cachedEmail) {
      const hydrated = await hydrateInlineImages(cachedEmail, accountId, mailbox);
      if (!isCurrent()) return;
      if (hydrated !== cachedEmail) get().addToCache(cacheKey, hydrated, cacheLimitMB);
      // The cached body is frozen at fetch time, but flags keep moving (mark
      // read/unread, sync, another client). The list row is the current copy.
      const row = selectedRow();
      const fresh = row?.flags ? { ...hydrated, flags: row.flags } : hydrated;
      publish({ selectedEmail: withAccount(fresh), selectedEmailSource: source, loadingEmail: false });
      await _autoMarkRead(useMailStore, {
        email: fresh, accountId, mailbox, uid: realUid, account, row, isCurrent,
      });
      return;
    }

    // 2. Check Maildir for cached .eml file
    const headerRow = selectedRow();
    const localEmail = await _readVerifiedLocal(accountId, mailbox, realUid, headerRow);
    if (!isCurrent()) return;

    const usableLocal = localEmail && (source === 'local-only' || localEmail.html !== undefined);
    // Vault miss (On Demand, or evicted by Keep Recent / Index Only): the
    // index's snippet stands in while the body downloads.
    if (!usableLocal && source !== 'local-only' && headerRow) {
      _snippetWhileLoading({ get, publish, selectedEmailId, accountId, mailbox, row: headerRow,
        build: text => withAccount({ ...headerRow, text, _bodyLoading: true }) });
    }

    if (usableLocal) {
      email = localEmail;
      actualSource = source === 'local-only' ? 'local-only' : 'local';
      get().addToCache(cacheKey, email, cacheLimitMB);
      // Opening a message marks it read on EVERY other path through here —
      // the cache hit, Graph, IMAP — and this one fell straight through to the
      // publish. So an archived message, or any search hit the vault answered,
      // stayed unread on first open and only marked itself on a reopen, off
      // the in-memory cache. The server half is skipped where there is nothing
      // to write to (a vault-only copy, a row the server has lost): the same
      // rule applyFlag keeps, and without it the throw would be swallowed and
      // the vault write below it never happen.
      email = await _autoMarkRead(useMailStore, {
        email, accountId, mailbox, uid: realUid, account, row: headerRow, isCurrent,
        serverless: actualSource === 'local-only' || !!headerRow?.serverDeleted || !!headerRow?.serverAbsent,
      });
      if (!isCurrent()) return;
    } else if (source === 'local-only') {
      // Local-only means there is no server copy to fall back to, so a vault
      // copy that failed the check above leaves nothing to render. Throwing
      // hands the catch below its header-only path, which shows the row with
      // an explicit body error — the one honest option left.
      throw new Error(t('errors.noLocalCopyUidMismatch'));
    } else if (isLocalMailbox(get().localFolders, accountId, mailbox)) {
      // Nor does a vault-only folder (an MBOX import kept on this computer):
      // no server holds it, so the vault's copy is the only body there is.
      throw new Error(t('errors.noLocalCopyUidMismatch'));
    } else if (account && isGraphAccount(account)) {
      // 3a. Graph API: fetch full message by Graph message ID
      const freshAccount = account;

      // Row `_graphId` first, then the positional map, then a relist — the
      // ladder now lives in cacheManager and is shared with the delete, move
      // and mark-read paths, which used to read the map raw.
      const graphId = await resolveGraphMessageId(accountId, mailbox, realUid, { row: headerRow, account: freshAccount });
      if (!isCurrent()) return;

      if (graphId) {
        const graphMsg = await api.graphGetMessage(freshAccount, graphId);
        if (!isCurrent()) return;
        email = graphMessageToEmail(graphMsg, realUid);
        actualSource = 'server';
        get().addToCache(cacheKey, email, cacheLimitMB);

        api.graphCacheMime(freshAccount, graphId, mailbox, realUid)
          .catch(e => console.warn('[selectEmail] Background MIME cache failed:', e));

        email = await _autoMarkRead(useMailStore, {
          email, accountId, mailbox, uid: realUid, account: freshAccount, row: headerRow, graphId, isCurrent,
        });
      } else {
        console.warn('[selectEmail] No Graph message ID found for UID', realUid);
      }
    } else if (account) {
      // 3b. IMAP
      try {
        email = await api.fetchEmailLight(account, realUid, mailbox, accountId);
      } catch (fetchError) {
        // One quiet retry, and only for the failure modes above — every other
        // rejection (including a gone uid) falls straight through to the
        // ordinary catch below. Skipped once the user has moved off this
        // message: nothing here may still publish into the reader.
        if (!_isRetryableBodyFetchError(fetchError) || !isCurrent()) throw fetchError;
        email = await api.fetchEmailLight(account, realUid, mailbox, accountId);
      }
      if (!isCurrent()) return;
      actualSource = 'server';
      get().addToCache(cacheKey, email, cacheLimitMB);

      // The daemon auto-cached the body it just fetched and said so: mark it
      // saved off that answer, with no vault read. `email.uid` is the
      // server's uid, the one the file was stored under (it can differ from
      // `realUid`). Functional, against the live store: only a view that
      // shows this folder takes it — in another single folder the same
      // number names a different message.
      if (email?.vaultCached) {
        const savedUid = email.uid ?? realUid;
        publish(s => {
          const showsFolder = spansMailboxes(s) || (s.activeAccountId === accountId && s.activeMailbox === mailbox);
          const savedKey = vaultKey(accountId, mailbox, savedUid);
          if (!showsFolder || s.savedEmailIds?.has(savedKey)) return {};
          return { savedEmailIds: new Set([...(s.savedEmailIds || []), savedKey]) };
        });
      }

      email = await _autoMarkRead(useMailStore, {
        email, accountId, mailbox, uid: realUid, account, row: headerRow, isCurrent,
      });
    }

    // Inline images live in the .eml the light fetch just cached — pull them in
    const withInline = await hydrateInlineImages(email, accountId, mailbox);
    if (!isCurrent()) return;
    if (withInline !== email) {
      email = withInline;
      get().addToCache(cacheKey, email, cacheLimitMB);
    }

    // Update hasAttachments on the list item
    const hasReal = hasRealAttachments(email);
    publish(state => ({
      selectedEmail: withAccount(email),
      selectedEmailSource: actualSource,
      emails: state.emails.map(e => sameMessage(e, { accountId, mailbox, uid: realUid }, state) ? { ...e, hasAttachments: hasReal } : e),
    }));
  } catch (error) {
    if (!isCurrent()) return;
    console.error('[selectEmail] Failed to load email:', error);
    console.error('[selectEmail] Error details:', { name: error.name, message: error.message, status: error.status, stack: error.stack });
    const detail = error.message || String(error);

    // Header-only is a FAILURE, not a message with a short body: the row's own
    // subject used to be written into `text`, which the viewer then rendered as
    // if it were the body — a fetch that never returned looked exactly like an
    // email whose body is its subject. `_bodyError` is what makes the two
    // distinguishable downstream (EmailViewer shows it, with a retry).
    const headerOnly = () => {
      const headerEmail = selectedRow();
      if (!headerEmail) {
        publish({ error: decodeImapUtf7(`Failed to load email (UID ${realUid}, ${mailbox}): ${detail}`) });
        return;
      }
      publish({
        selectedEmail: withAccount({
          ...headerEmail,
          text: headerEmail.snippet || '',
          _bodyError: detail,
          // A proven removal is not a failed fetch. Both leave the body
          // unloaded, and the viewer used to say the same alarming thing about
          // each — "Couldn't load this message", with a retry that cannot
          // succeed because the server has already answered. The flag is what
          // lets the viewer name what actually happened.
          _bodyGone: error?.messageGone === true,
        }),
        selectedEmailSource: 'header-only',
      });
    };

    try {
      // Same check as the primary read: a fallback is still a render, and the
      // wrong message is worse here than an honest "body did not load".
      const localEmail = await _readVerifiedLocal(accountId, mailbox, realUid, selectedRow());
      if (!isCurrent()) return;
      if (localEmail) {
        publish({ selectedEmail: withAccount(localEmail), selectedEmailSource: 'local-only' });
      } else {
        headerOnly();
      }
    } catch (fallbackError) {
      if (!isCurrent()) return;
      console.error('[selectEmail] Fallback also failed:', fallbackError);
      headerOnly();
    }

    // The server proved this uid is not in the mailbox (MessageGoneError is
    // thrown only after a tagged OK with no rows — see uid_still_present).
    // Deleting the message from another client used to leave the row behind
    // for good: it errored on every click and came back on every reload,
    // because the header sidecar still held it. Last, so the viewer keeps
    // whatever it just rendered — an archived copy, or the header with the
    // reason on it — and the row's disappearance is explained rather than
    // silent. `skipRefresh` because loadEmails() is a whole mailbox reload
    // and the caller only clicked a row.
    if (isCurrent() && error?.messageGone) {
      try {
        await applyServerRemoval(realUid, { accountId, mailbox, isUnified, skipRefresh: true, clearSelection: false });
      } catch (pruneError) {
        console.warn('[selectEmail] Could not prune the vanished row:', pruneError);
      }

      // This mailbox lost the message — which on its own is the most ordinary
      // event there is: an archive, a filter, a delete-to-Bin all look exactly
      // like this, and the message is alive under another folder. But it is
      // ALSO what it looks like when someone else deleted the mail for good,
      // and for an archived message that is the difference between a vault
      // holding a spare copy and a vault holding the only one. So ask: is this
      // Message-ID in ANY folder? The sweep writes its verdict to the vault
      // entry, so the row keeps it across reloads.
      //
      // Only for a message the vault actually holds — nothing rides on the
      // answer otherwise — and never awaited: it is a SELECT per folder, and
      // the click that started this is waiting on `loadingEmail`.
      if (isCurrent() && get().archivedEmailIds?.has(vaultKey(accountId, mailbox, realUid))) {
        probeServerCopy(realUid, { accountId, mailbox })
          .catch(probeError => console.warn('[selectEmail] Server-wide check failed:', probeError));
      }
    }
  } finally {
    publish({ loadingEmail: false });

    // Pre-fetch adjacent email bodies in background
    if (isCurrent()) get()._prefetchAdjacentEmails(realUid);
  }
}
