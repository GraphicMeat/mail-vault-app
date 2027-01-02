// ── messageMutations workflow — archive, delete, mark, move, export ──

import { vaultTails } from '../vaultWrites';
import * as db from '../db';
import * as api from '../api';
import { send } from '../transport';
import { daemonCall } from '../daemonClient';
import { binCaptureError } from '../../utils/binCapture';
import { isImportUid } from '../../utils/importUid';
import { useSettingsStore } from '../../stores/settingsStore';
import { isGraphAccount } from '../graphConfig';
import { isJmapAccount } from '../providerKind';
import { resolveGraphMessageId } from '../cacheManager';
import { _resolveUnifiedContext, requireUnifiedContext, _selKey, _parseSelKey, spansMailboxes, resolveEmailLocation, emailKey, emailScopeKey, sameMessage, rowIdentity, selectionKey, nextAfterRemoval, afterDeleteRule, viewId, vaultKey, vaultKeys } from '../../stores/slices/unifiedHelpers';
import { pruneSelectedThread, READER_CLOSED } from '../../stores/slices/readerThread';
import { filterUnread, isUnread, normalizeMessageId } from '../../utils/emailParser';
import { visibleMail } from '../../utils/visibleMail';
import { isLocalMailbox } from './mailboxTree';
import { forget as forgetHeaderMemo } from '../headerMemo';
import { cancelPendingMarkRead } from './selectEmail';
import {
  bumpFlagChangeCounter, addArchivedGroupUid, setArchivedGroup, getArchivedGroup, deriveArchivedUnion, mergeArchivedGroup,
} from '../../stores/slices/messageListSlice';
import { useConnectivityStore } from '../../stores/connectivityStore';
import { shiftInbox } from '../../stores/unreadCounts';
import { dismissFollowUpsAt } from '../../stores/followUpStore';
import { withoutUids } from '../../stores/slices/serverUids';
import { patchEverywhere, resolvePool, indexRows } from '../../stores/messageRows';
import { mailboxLabel } from '../../utils/imapUtf7';
import { formatPurgeEverywhereOutcome, splitChangedOutcome } from '../../utils/purgeOutcome';
import { retainSelectionSnapshots, captureSelectionSnapshot, coherentNativeIdentity } from '../headerIdentity.js';
import { captureBulkScope } from '../bulkSelection.js';
import { bulkOperationManager, originalTargetId, groupBulkTargets } from '../BulkOperationManager.js';
import { retryAfterResync } from './purgeResync.js';
import { useMailStore as nativePurgeStore } from '../../stores/mailStore';
// Aliased: this module binds `t` locally (tombstone loop vars), which
// would shadow the catalog lookup inside those callbacks.
import { t as tr, tErr } from '../../i18n/index.js';


/**
 * What the app still sends itself goes again quietly when it fails: five more
 * tries, waiting 1, 2, 4, 8 and 16 seconds. That is a Graph account's delete
 * (the daemon's queue cannot replay it) and a delete everywhere (purge) whose
 * run could not finish a target. Unit tests run the same schedule with no
 * wait. A queued delete has no such loop here: the daemon's delete queue
 * retries it (src-daemon/src/delete_queue.rs).
 */
const QUIET_RETRY = {
  retries: 5,
  baseMs: import.meta.env?.MODE === 'test' ? 0 : 1000,
};
const quietRetryDelay = (retry) => QUIET_RETRY.baseMs * 2 ** retry;
const _wait = (ms) => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve());

async function _withQuietRetries(send) {
  for (let retry = 0; ; retry++) {
    try {
      return await send();
    } catch (error) {
      if (retry >= QUIET_RETRY.retries) throw error;
      await _wait(quietRetryDelay(retry));
    }
  }
}

// The one place a delete that is not queued (Graph, a local-only copy) and
// failed, or one the queue refused for good, is said.
async function _reportDeleteFailure(error) {
  const { useMailStore } = await import('./boundStore');
  useMailStore.setState({ error: tr('list.deleteFailed', { err: error?.message || String(error) }) });
}

// A bin capture's reason, in a sentence of its own for this warning. Not the
// errors.E_BIN_CAPTURE_* copy: that one says "Try again" and "was not
// deleted", which a row the user can no longer reach, and a delete MailVault
// is still retrying, must not.
const NOT_YET_BY_CAPTURE = {
  fetch: 'list.deleteNotYet_fetch',
  timeout: 'list.deleteNotYet_timeout',
  busy: 'list.deleteNotYet_busy',
  write: 'list.deleteNotYet_write',
};

// A queued delete the server refused on every round of its submit: the row
// stays gone (the daemon keeps trying), and one warning says why the server
// still has it. `reason` is the daemon's wire string: a bin capture's
// `E_BIN_CAPTURE:<reason>: <detail>`, a catalog key, or the server's text.
// Anything but a known capture reason goes in the generic sentence, which
// supplies its own full stop.
async function _reportNotDeletedYet(reason) {
  const capture = binCaptureError(reason);
  const key = capture instanceof Error ? NOT_YET_BY_CAPTURE[capture.reason] : undefined;
  let message;
  if (key) {
    message = tr(key);
  } else {
    const why = String(capture instanceof Error ? capture.message : tErr(reason)).trim().replace(/[.。]+$/u, '');
    message = tr('list.deleteNotYet', { reason: why });
  }
  const { useMailStore } = await import('./boundStore');
  // `errorTypeFor` pins the warning tint to this exact message (utils/errorToast.js).
  useMailStore.setState({ error: message, errorType: 'warning', errorTypeFor: message });
}


/**
 * Reload the list that is actually on screen.
 *
 * `loadEmails()` reloads one (account, mailbox) — and a branch listing, via
 * loadSubtree. It knows nothing about the unified view, where `activeMailbox`
 * is the literal 'UNIFIED': no account can SELECT that, which is why every
 * other reload in this file is guarded with `if (!isUnified)`.
 *
 * The three that were not guarded are exactly the ones that put rows BACK — an
 * undo, and the repaint after a move. Taking rows out hides that: the
 * optimistic update already did what the user asked, so a reload of a folder
 * that does not exist changes nothing visible. Putting one back needs the
 * reload to land, and in All Inboxes it never did: the message returned to the
 * server and the row stayed off the screen.
 *
 * `refreshCurrentView` is the one verb that knows all three view shapes. The
 * workflow, not the store action of the same name — that one throttles to a
 * run per 15 s, and an undo that repaints a quarter of a minute later is the
 * same bug wearing a timer.
 */
export async function reloadListInView() {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  // Every caller put mail back or moved it: the saved views hold other mail now.
  viewCountsStale();
  if (get().activeMailbox !== 'UNIFIED') return get().loadEmails();
  // A cache-merge repaint (loadUnifiedInbox alone) would bring the row back
  // carrying the uid the delete retired — the move back gave the message a new
  // one. The accounts have to be refetched for the row to be clickable.
  const { refreshCurrentView } = await import('./refreshAccounts');
  // A repaint, not the verb that asked for it: the delete, undo or move has
  // already happened, and one account the refresh could not reach must not
  // be reported as that verb failing ("Delete failed: Native refresh failed").
  // refreshCurrentView has repainted from what did arrive.
  try {
    await refreshCurrentView();
  } catch (error) {
    console.warn('[reloadListInView] The accounts could not all be refreshed; the list shows what arrived:', error);
  }
}


// Rows a selection key can be resolved against, beyond the loaded lists.
// The flag and move workflows read them through resolvePool (the registry);
// the delete and purge paths still build their own pools from these, in an
// order that decides which copy's local-only proof they read.
//
// A search hit can name a message no list holds — it is in `searchResults` and
// nowhere else. A pool without them resolved that key to no row, and the row
// is what carries the local-only proof the delete paths refuse to guess at, so
// a ticked local-only hit would have been journalled as a server delete.
// Search rows go FIRST everywhere they are merged in: a real list row is the
// better copy wherever both exist, and the maps built from these pools keep
// either the first or the last entry depending on the site.
async function _searchRows() {
  // One after the other: searchStore loads searchRows itself, and two loads at once gave Vitest a half-loaded one.
  const { useSearchStore } = await import('../../stores/searchStore');
  const { searchedRows } = await import('../../stores/searchRows');
  return searchedRows(useSearchStore.getState());
}

// One message as the custody store keeps it. `local_index_append` upserts by
// uid, so this doubles as the shape any later writer has to preserve — see
// markServerDeleted, which re-appends an entry to add one field.
export function indexEntryFor(email, extra = {}) {
  return {
    uid: email.uid,
    from: email.from,
    to: email.to,
    subject: email.subject,
    date: email.date,
    provider: email.provider ?? (email.source === 'graph' ? 'graph' : null),
    ...(Object.hasOwn(email, 'messageDate') ? { messageDate: email.messageDate } : {}),
    receivedAt: email.receivedAt ?? email.internalDate ?? null,
    sentAt: email.sentAt ?? null,
    cc: email.cc || [],
    bcc: email.bcc || [],
    listId: email.listId ?? null,
    listUnsubscribe: email.listUnsubscribe ?? null,
    listUnsubscribePost: email.listUnsubscribePost ?? null,
    precedence: email.precedence ?? null,
    flags: email.flags || [],
    has_attachments: email.hasAttachments || email.has_attachments || false,
    message_id: email.messageId || email.message_id || null,
    in_reply_to: email.inReplyTo || email.in_reply_to || null,
    references: email.references || null,
    snippet: email.snippet || '',
    source: 'local',
    ...extra,
  };
}


// Maildir flags for a fresh vault copy: archived, plus whatever the server
// says about read state. `seen` used to be hardcoded, which is where every
// downstream lie about a vault message's read state began — the file name is
// what restore uploads, what the mirror copies, and what a vault row reads.
export const vaultStoreFlags = (flags = []) => [
  'archived',
  ...(flags.includes('\\Seen') ? ['seen'] : []),
  ...(flags.includes('\\Flagged') ? ['flagged'] : []),
  ...(flags.includes('\\Answered') ? ['replied'] : []),
];


// A body fetch that came back "the server does not hold this uid" (a tagged OK
// with no rows, twice — see uid_still_present) proves the same fact selectEmail
// acts on: the row is stale, not the fetch. Prune it rather than report a
// failure the user can only retry into the same answer. Every OTHER failure
// proves nothing about the server and must be left alone.
//
// Same flags as selectEmail's prune: `skipRefresh` because this started as one
// row's action, not a mailbox reload, and `deletedByUs` left false — this app
// issued no delete, so nothing may stamp custody with one.
export async function _pruneIfGone(error, uid, { accountId, mailbox, isUnified = false }) {
  if (!error?.messageGone) return false;
  try {
    await applyServerRemoval(uid, {
      accountId, mailbox, isUnified, skipRefresh: true, clearSelection: false,
    });
  } catch (pruneError) {
    console.warn('[messageMutations] Could not prune the vanished row:', pruneError);
  }
  return true;
}


// ── saveEmailLocally workflow ──

export async function saveEmailLocally(uid) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const state = get();
  const isUnified = spansMailboxes(state);
  const unified = isUnified ? _resolveUnifiedContext(uid, state) : null;
  const accountId = unified?.accountId || state.activeAccountId;
  const mailbox = (unified?.mailbox || state.activeMailbox) === 'UNIFIED' ? 'INBOX' : (unified?.mailbox || state.activeMailbox);
  const account = unified?.account || state.accounts.find(a => a.id === accountId);
  if (!account) return;
  // The uid, not the selection key a spanning view hands over: the key is not
  // a number, and everything below (the existence check, the archive, the cache
  // key, the row lookup) addresses a message by its uid inside one folder.
  uid = keyAfterUndo(get, unified?.uid ?? uid, accountId, mailbox);
  if (uid instanceof Promise) uid = await uid;

  const cacheKey = `${accountId}-${mailbox}-${uid}`;
  const cacheLimitMB = useSettingsStore.getState().cacheLimitMB;

  try {
    const alreadyCached = await db.isEmailSaved(accountId, mailbox, uid);
    if (alreadyCached) {
      await db.archiveEmail(accountId, mailbox, uid);
    } else {
      const email = await api.fetchEmail(account, uid, mailbox);

      if (!email.rawSource) {
        throw new Error(tr('errors.noRawSource'));
      }

      await send('maildir_store', {
        accountId: accountId,
        mailbox: mailbox,
        uid: email.uid,
        rawSourceBase64: email.rawSource,
        flags: vaultStoreFlags(email.flags),
      });
    }
    viewCountsStale();

    try {
      // This message's own row: in a list spanning accounts and folders another
      // row carries the same number, and its header would be written here.
      const target = { accountId, mailbox, uid };
      const emailData = get().emails?.find(e => sameMessage(e, target, get())) || get().sortedEmails?.find(e => sameMessage(e, target, get()));
      if (emailData) {
        await api.appendLocalIndex(accountId, mailbox, [indexEntryFor(emailData)]);
      }
    } catch (e) {
      console.warn('[mailStore] Failed to update the custody entry:', e);
    }

    if (!isUnified) {
      const [vault, localEmails] = await Promise.all([
        db.getVaultUidSets(accountId, mailbox),
        db.getLocalEmails(accountId, mailbox),
      ]);
      // I-5: `null` means "could not read" — keep whatever the store already
      // had rather than adopting "the vault holds nothing".
      setArchivedGroup(accountId, mailbox, vault?.archived ?? null);
      // The reads yielded: publish only onto the folder they describe.
      const live = get();
      if (live.activeAccountId === accountId && live.activeMailbox === mailbox) {
        useMailStore.setState({
          savedEmailIds: vaultKeys(accountId, mailbox, vault?.saved) ?? live.savedEmailIds,
          archivedEmailIds: vaultKeys(accountId, mailbox, vault?.archived) ?? live.archivedEmailIds,
          localEmails: localEmails ?? live.localEmails,
        });
      }
    }
    get().updateSortedEmails();
  } catch (error) {
    // The one failure that is not a failure: the server proved the uid is
    // gone. The banner below would claim "your server copy is still there",
    // which is exactly false here, so prune the row and say nothing — the row
    // leaving the list IS the explanation, as it is in selectEmail.
    if (await _pruneIfGone(error, uid, { accountId, mailbox, isUnified })) return;
    // Says what did NOT happen, too: an archive that fails is the moment a
    // user most needs to know their server copy is still there.
    useMailStore.setState({ error: tr('svc.messageMutations.couldCopyEmailIntoVault', { error: error.message }) });
    throw error;
  }
}


// ── saveEmailsLocally workflow ──
//
// Takes ROWS, not uids. A uid names a message only inside one mailbox of one
// account, and the rows a thread or a selection hands over do not all live in
// the view's: the all-inboxes list mixes every account under the placeholder
// mailbox 'UNIFIED', and a single folder's list merges Sent copies in. Reading
// the location off the view sent every one of those to `archive_emails` under
// the last-activated account and a mailbox no server has — "Archived with 3
// error(s)" on a thread opened from All Inboxes. Each row resolves its own
// location and the run is one archive per (account, mailbox). A row whose
// location cannot be resolved is skipped: a guessed folder archives a different
// message under this uid.
//
// Never ends in an error: the archive is journalled before it is asked for, so
// what the server would not give now is finished by replayOps (reconnect, every
// 5 minutes, next launch) and shown as queued. The phone's engine keeps its own
// queue and answers `queued`.

export async function saveEmailsLocally(rows) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const state = get();
  const groups = new Map();
  for (const row of rows || []) {
    const loc = row?.uid != null ? resolveEmailLocation(row, state) : null;
    if (!loc) continue;
    const key = `${loc.accountId}|${loc.mailbox}`;
    if (!groups.has(key)) groups.set(key, { ...loc, uids: [] });
    let uid = keyAfterUndo(get, row.uid, loc.accountId, loc.mailbox);
    if (uid instanceof Promise) uid = await uid;
    groups.get(key).uids.push(uid);
  }
  if (groups.size === 0) return;

  const tally = { total: [...groups.values()].reduce((n, g) => n + g.uids.length, 0), completed: 0, errors: 0 };
  useMailStore.setState({ bulkSaveProgress: { ...tally, active: true } });
  const owe = [...groups.values()].map(({ accountId, mailbox, uids }) => ({ op: 'archive', accountId, mailbox, uids }));
  const journalled = window.__TAURI__?.core?.invoke ? await Promise.all(owe.map(op => db.queueOp(op))) : [];
  const cancelled = async () => {
    // Cancel clears the progress object (accountSlice.cancelArchive).
    if (get().bulkSaveProgress) return false;
    await Promise.all(owe.filter((_, i) => journalled[i] != null).map(op => db.clearOps(op)));
    return true;
  };
  for (const [i, group] of [...groups.values()].entries()) {
    if (await cancelled()) return;
    await _archiveGroup(useMailStore, group, tally, journalled[i] != null);
  }
  if (await cancelled()) return;
  // Every message was gone from the server: its row left, nothing to say.
  useMailStore.setState({ bulkSaveProgress: tally.total ? { ...tally, active: false } : null });
  if (!window.__TAURI__?.core?.invoke) {
    setTimeout(() => useMailStore.setState({ bulkSaveProgress: null }), 3000);
  }
}

// Tries after the first, before the archive is left to the queue.
const ARCHIVE_RETRIES = 3;

/**
 * Ask once for these messages. `done` is in the vault, `gone` the server proved
 * it no longer has (its row is taken out), `queued` waits in the phone engine's
 * own queue, and `owed` is everything else.
 */
async function _archiveUids(useMailStore, account, mailbox, uids) {
  const accountId = account.id;
  let result;
  try {
    result = await send('archive_emails', { accountId, accountJson: JSON.stringify(account), mailbox, uids });
  } catch (err) {
    console.error('[saveEmailsLocally] archive_emails failed:', err);
    return { done: [], gone: [], queued: [], owed: uids, error: String(err?.message || err) };
  }
  const gone = result?.gone || [];
  const queued = result?.queued || [];
  for (const uid of gone) {
    await _pruneIfGone({ messageGone: true }, uid, { accountId, mailbox, isUnified: spansMailboxes(useMailStore.getState()) });
  }
  const rest = uids.filter(uid => !gone.includes(uid) && !queued.includes(uid));
  let done = rest;
  if ((result?.completed ?? uids.length) < rest.length) {
    // The reply counts, the vault names. Unreadable: all owed, as archiving
    // what is archived already does nothing.
    const archived = (await db.getVaultUidSets(accountId, mailbox))?.archived;
    done = rest.filter(uid => archived?.has(uid));
  }
  return { done, gone, queued, owed: rest.filter(uid => !done.includes(uid)), error: result?.lastError || '', limited: !!result?.bandwidthLimited };
}

/** replayOps: one journalled archive, asked once more. */
export async function replayArchive(account, { mailbox, uids }) {
  const { useMailStore } = await import('./boundStore');
  const { done, gone, owed, error } = await _archiveUids(useMailStore, account, mailbox, uids);
  if (done.length) await _foldVaultGroup(useMailStore, { accountId: account.id, mailbox, account });
  return { done: [...done, ...gone], owed, error };
}

// One (account, mailbox) of a saveEmailsLocally run. `tally` is the whole run's
// count: progress is painted as run totals, so a thread spanning two folders
// reads as one archive, not two that each restart at zero.
async function _archiveGroup(useMailStore, { accountId, mailbox, uids }, tally, journalled) {
  const get = () => useMailStore.getState();
  let account = get().accounts.find(a => a.id === accountId);
  if (!account) {
    tally.errors += uids.length;
    return;
  }

  const base = { completed: tally.completed, errors: tally.errors };
  const paint = (completed, errors) => {
    tally.completed = base.completed + completed;
    tally.errors = base.errors + errors;
    useMailStore.setState({ bulkSaveProgress: { ...tally, active: true } });
  };
  // `archivedEmailIds` holds the folder on screen, or the union of a list
  // spanning mailboxes: a group that is not in the view has no place in it.
  const s0 = get();
  const paintsIds = spansMailboxes(s0) || (accountId === s0.activeAccountId && mailbox === s0.activeMailbox);

  if (window.__TAURI__?.core?.invoke) {
    console.log('[saveEmailsLocally] Starting Tauri archive for', uids.length, 'UIDs in', accountId, mailbox);

    const done = [];
    let unlisten;
    try {
      const { listen } = await import('@tauri-apps/api/event');
      unlisten = await listen('archive-progress', (event) => {
        const p = event.payload;
        // Task 3.3 (R3.2 / N3): archive-progress carries no accountId/mailbox
        // today, so any event whose group happens to match the account/
        // mailbox on screen gets painted - including a scheduled backup's
        // event for a completely different account. Take only this group's
        // own archive run.
        if (p.operation !== 'archive' || p.accountId !== accountId || p.mailbox !== mailbox) return;
        const current = get().bulkSaveProgress;
        if (current && !current.active) return;

        // Not its errors: what fails here is tried again, then queued.
        paint(done.length + p.completed, 0);

        if (p.lastUid && paintsIds) {
          // Keep this group's own cache in sync too (see messageListSlice's
          // _archivedIdsByGroup), so a later narrow to exactly this
          // account/mailbox still has this uid even if its own re-read fails.
          addArchivedGroupUid(accountId, mailbox, p.lastUid);
          const { archivedEmailIds } = get();
          const archivedKey = vaultKey(accountId, mailbox, p.lastUid);
          if (!archivedEmailIds.has(archivedKey)) {
            const updated = new Set(archivedEmailIds);
            updated.add(archivedKey);
            useMailStore.setState({ archivedEmailIds: updated });
            get().updateSortedEmails();
          }
        }
      });
    } catch (e) {
      console.warn('[saveEmailsLocally] Failed to register event listener:', e);
    }

    let owed = uids;
    try {
      for (let retry = 0; ; retry++) {
        const r = await _archiveUids(useMailStore, account, mailbox, owed);
        done.push(...r.done);
        owed = r.owed;
        tally.total -= r.gone.length;
        if (r.queued.length) tally.queued = (tally.queued || 0) + r.queued.length;
        if (journalled && r.done.length + r.gone.length) {
          await db.clearOps({ op: 'archive', accountId, mailbox, uids: [...r.done, ...r.gone] });
        }
        // Cancelled: the caller takes the rest off the queue.
        if (!get().bulkSaveProgress) return;
        paint(done.length, 0);
        if (!owed.length || r.limited || retry >= ARCHIVE_RETRIES || !useConnectivityStore.getState().online) {
          if (owed.length) for (const uid of owed) db.noteOpFailure({ op: 'archive', accountId, mailbox, uid }, r.error);
          break;
        }
        await _wait(quietRetryDelay(retry));
        if (!get().bulkSaveProgress) return;
      }
      if (done.length) await _foldVaultGroup(useMailStore, { accountId, mailbox, account });
    } finally {
      if (unlisten) unlisten();
    }
    if (!get().bulkSaveProgress) return;
    if (owed.length && journalled) tally.queued = (tally.queued || 0) + owed.length;
    paint(done.length, journalled ? 0 : owed.length);
    return;
  }

  const cacheLimitMB = useSettingsStore.getState().cacheLimitMB;
  const emails = [];
  let completed = 0;
  let errors = 0;

  for (const uid of uids) {
    if (!get().bulkSaveProgress) break;

    try {
      const email = await api.fetchEmail(account, uid, mailbox);
      get().addToCache(`${accountId}-${mailbox}-${uid}`, email, cacheLimitMB);
      emails.push(email);
      completed++;
    } catch (error) {
      // Proven-gone gets the row pruned here too, but still counts against the
      // run: the user asked for this message to be archived and it was not.
      // A group's rows carry their own location, so the live view may well
      // span mailboxes — read it here rather than assuming a single folder.
      await _pruneIfGone(error, uid, { accountId, mailbox, isUnified: spansMailboxes(get()) });
      console.error(`Failed to fetch email ${uid}:`, error);
      errors++;
    }
    paint(completed, errors);
  }

  if (!get().bulkSaveProgress) return;

  if (emails.length > 0) {
    await db.saveEmails(emails, accountId, mailbox);
    await _foldVaultGroup(useMailStore, { accountId, mailbox, account });
  }
}

// Re-read the vault sets for the (account, mailbox) a write just landed in and
// fold them into the view. A single folder's list holds one mailbox's sets, so
// only its own pair is refreshed — another folder's ids would collide by bare
// uid. A list spanning mailboxes holds the union (see loadUnifiedInbox), so the
// group's ids are added and its slice of `localEmails` replaced, stamped the
// way that loader stamps them.
async function _foldVaultGroup(useMailStore, { accountId, mailbox, account }) {
  const get = () => useMailStore.getState();
  // The vault took mail in, whatever folder is on screen.
  viewCountsStale();
  const state = get();
  const spans = spansMailboxes(state);
  if (!spans && (accountId !== state.activeAccountId || mailbox !== state.activeMailbox)) return;

  const vault = await db.getVaultUidSets(accountId, mailbox);
  let locals = await db.readLocalEmailIndex(accountId, mailbox);
  if (!locals) locals = await db.getLocalEmails(accountId, mailbox);

  // I-5: an unknown read (`null`) keeps this group's own last-known ids
  // (setArchivedGroup skips a null write) rather than adopting "nothing is
  // archived"; unknown saved ids and rows keep the store's, below.
  setArchivedGroup(accountId, mailbox, vault?.archived ?? null);

  // The reads yielded: the view may have moved since `state` was taken.
  const s = get();
  if (spansMailboxes(s) !== spans) return;
  if (!spans) {
    if (accountId !== s.activeAccountId || mailbox !== s.activeMailbox) return;
    const archivedEmailIds = deriveArchivedUnion(s.archivedEmailIds, [[accountId, mailbox]]);
    useMailStore.setState({ savedEmailIds: vaultKeys(accountId, mailbox, vault?.saved) ?? s.savedEmailIds, archivedEmailIds, localEmails: locals ?? s.localEmails });
    get().updateSortedEmails();
    return;
  }

  const own = (e) => (e._accountId || s.activeAccountId) === accountId && (e._mailbox || 'INBOX') === mailbox;
  useMailStore.setState({
    savedEmailIds: new Set([...s.savedEmailIds, ...(vaultKeys(accountId, mailbox, vault?.saved) || [])]),
    // A spanning view only grows as groups come into it, so merge this
    // group's cached ids (never the whole map) into the existing union.
    archivedEmailIds: mergeArchivedGroup(s.archivedEmailIds, accountId, mailbox),
    ...(locals ? {
      localEmails: [
        ...(s.localEmails || []).filter(e => !own(e)),
        ...locals.map(e => ({ ...e, _accountEmail: account?.email, _accountId: accountId, _mailbox: mailbox })),
      ],
    } : {}),
  });
  get().updateSortedEmails();
}


// ── saveSelectedLocally workflow ──

export async function saveSelectedLocally() {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const state = get();
  const { selectedEmailIds } = state;
  if (selectedEmailIds.size === 0) return;
  const keys = Array.from(selectedEmailIds);
  useMailStore.setState({ selectedEmailIds: new Set(), selectedEmailSnapshots: new Map() });
  // Each key names its own account and folder (a full key), or the view's (a
  // bare uid) — the same reading every other selection workflow does.
  const emailMap = indexRows(resolvePool(state), e => selectionKey(e, state));
  const rows = [];
  for (const key of keys) {
    const ctx = _resolveKeyContext(key, state, emailMap, { require: false });
    if (!ctx) {
      console.warn('[saveSelectedLocally] skipped a row that names no account:', key);
      continue;
    }
    rows.push({ uid: ctx.uid, _accountId: ctx.accountId, _mailbox: ctx.mailbox });
  }
  await get().saveEmailsLocally(rows);
}


// ── removeLocalEmail workflow ──

// Where one uid (or full key) to unarchive lives, or null when it cannot be
// proven: an explicit location must agree with the key, and a bare uid in a
// spanning view must name exactly one loaded (account, mailbox).
function _removalContext(state, uidOrKey, location) {
  const parsed = _parseSelKey(uidOrKey);
  const explicit = location != null;
  let context = null;

  if (explicit) {
    const { accountId, mailbox } = location;
    if (!accountId || !mailbox || mailbox === 'UNIFIED'
      || !state.accounts?.some(account => account.id === accountId)
      || (parsed.accountId && parsed.accountId !== accountId)
      || (parsed.mailbox && parsed.mailbox !== mailbox)) {
      console.warn('[removeLocalEmail] refused an incomplete or conflicting location:', uidOrKey, location);
      return null;
    }
    context = { uid: parsed.uid, accountId, mailbox };
  } else if (parsed.accountId && parsed.mailbox) {
    if (parsed.mailbox !== 'UNIFIED' && state.accounts?.some(account => account.id === parsed.accountId)) {
      context = { uid: parsed.uid, accountId: parsed.accountId, mailbox: parsed.mailbox };
    }
  } else if (spansMailboxes(state)) {
    // A bare uid is safe in a spanning view only when the loaded rows prove
    // exactly one location. Repeated copies of the same row across lists are
    // one candidate; the same uid in another account or mailbox is ambiguous.
    const rows = [
      ...(state.emails || []), ...(state.sortedEmails || []), ...(state.localEmails || []),
      ...(state.sentEmails || []), ...(state.selectedEmail ? [state.selectedEmail] : []),
    ];
    const matches = new Map();
    for (const email of rows) {
      if (String(email.uid) !== String(parsed.uid)) continue;
      const resolved = email._accountId ? _resolveUnifiedContext(_selKey(email), state) : null;
      const loc = resolved || resolveEmailLocation(email, state);
      const accountId = resolved?.accountId || loc?.accountId;
      const mailbox = resolved?.mailbox || loc?.mailbox;
      if (!accountId || !mailbox || mailbox === 'UNIFIED') continue;
      if (parsed.accountId && accountId !== parsed.accountId) continue;
      matches.set(JSON.stringify([accountId, mailbox, parsed.uid]), { uid: parsed.uid, accountId, mailbox });
    }
    if (matches.size === 1) context = matches.values().next().value;
  } else if (!parsed.accountId || parsed.accountId === state.activeAccountId) {
    const mailbox = state.activeMailbox;
    if (state.activeAccountId && mailbox && mailbox !== 'UNIFIED') {
      context = { uid: parsed.uid, accountId: state.activeAccountId, mailbox };
    }
  }

  if (!context) console.warn('[removeLocalEmail] refused an unresolved or ambiguous location:', uidOrKey);
  // Unarchive drops the vault copy and keeps the server's. A vault-only
  // folder's message has no server copy, so that would be its only copy gone,
  // with no deleted-bin copy kept.
  if (context && isLocalMailbox(state.localFolders, context.accountId, context.mailbox)) {
    console.warn('[removeLocalEmail] refused: the only copy, in a local folder:', uidOrKey);
    return null;
  }
  return context;
}

export async function removeLocalEmail(uidOrKey, location = null) {
  // The phone's account ids are not the uuids `deleteLocalEmail` reads out of a local id.
  if (import.meta.env.ARIA_PHONE) return removeLocalEmails([{ uid: uidOrKey, location }]);
  const { useMailStore } = await import('./boundStore');
  const context = _removalContext(useMailStore.getState(), uidOrKey, location);
  if (!context) return;
  const { uid, accountId, mailbox } = context;

  await db.deleteLocalEmail(`${accountId}-${mailbox}-${uid}`);

  try {
    await api.removeFromLocalIndex(accountId, mailbox, uid);
  } catch (e) {
    console.warn('[mailStore] Failed to remove the custody entry:', e);
  }

  await _publishRemoval(useMailStore, { accountId, mailbox, uids: [uid] });
}

// ── removeLocalEmails: bulk unarchive ──
//
// `targets` are uids / full keys, or `{ uid, location }` (location may be
// null, resolved the way removeLocalEmail resolves it). Grouped by location:
// one `maildir_delete_many` per (account, mailbox), which prunes custody for
// every uid too, then one vault read and one publish. The per-uid loop it
// replaces paid a delete, a custody write, two vault reads and a publish per
// message.
export async function removeLocalEmails(targets) {
  const { useMailStore } = await import('./boundStore');
  const state = useMailStore.getState();
  const groups = new Map();
  for (const target of targets || []) {
    const { uid, location = null } = target && typeof target === 'object' ? target : { uid: target };
    const context = _removalContext(state, uid, location);
    if (!context) continue;
    const key = JSON.stringify([context.accountId, context.mailbox]);
    if (!groups.has(key)) groups.set(key, { accountId: context.accountId, mailbox: context.mailbox, uids: [] });
    groups.get(key).uids.push(context.uid);
  }
  let failure = null;
  for (const group of groups.values()) {
    try {
      await send('maildir_delete_many', { accountId: group.accountId, mailbox: group.mailbox, uids: group.uids.map(Number) });
    } catch (e) {
      // The phone has no such read: its rows are the list's, so a refusal is the caller's to say.
      if (import.meta.env.ARIA_PHONE) throw e;
      failure ??= e;
      // What did go shows by the read below; without one, nothing leaves the list.
      group.uids = [];
    }
    await _publishRemoval(useMailStore, group);
  }
  if (failure) throw failure;
}

// Re-read one (account, mailbox) after `uids` left its vault and fold it into
// the view on screen now, which may not be the one the removal started in.
async function _publishRemoval(useMailStore, { accountId, mailbox, uids }) {
  const get = () => useMailStore.getState();
  viewCountsStale();
  const removed = new Set(uids.map(String));
  const removedKeys = new Set(uids.map(uid => vaultKey(accountId, mailbox, uid)));
  const isRemoved = email => removed.has(String(email.uid));

  const [vault, storedLocalEmails] = await Promise.all([
    db.getVaultUidSets(accountId, mailbox),
    db.getLocalEmails(accountId, mailbox),
  ]);
  // Unknown (`null`) falls through to the `??` fallbacks below, which keep
  // the store's own rows and ids minus the removed uid.
  const savedEmailIds = vaultKeys(accountId, mailbox, vault?.saved) ?? null;
  const targetLocalEmails = storedLocalEmails?.filter(email => !isRemoved(email));
  setArchivedGroup(accountId, mailbox, vault?.archived ?? null);

  const live = get();
  const account = live.accounts?.find(item => item.id === accountId);
  const liveSpans = spansMailboxes(live);
  const liveRows = [
    ...(live.emails || []), ...(live.sortedEmails || []), ...(live.localEmails || []),
    ...(live.sentEmails || []), ...(live.selectedEmail ? [live.selectedEmail] : []),
  ];
  const rowLocation = email => resolveEmailLocation(email, live);
  const isTargetRow = email => {
    const loc = rowLocation(email);
    return loc?.accountId === accountId && loc?.mailbox === mailbox;
  };
  const inSubtree = live.mailboxScope?.paths?.includes(mailbox) && live.activeAccountId === accountId;
  const inUnifiedFolder = live.activeMailbox === 'UNIFIED'
    && mailbox === (live.unifiedFolder || 'INBOX')
    && live.accounts?.some(item => item.id === accountId);
  const targetInView = liveSpans && (inSubtree || inUnifiedFolder || liveRows.some(isTargetRow));
  const activeFolder = !liveSpans && live.activeAccountId === accountId && live.activeMailbox === mailbox;
  const readerStillNames = uids.some(uid => selectionStillNames(get, { uid, accountId, mailbox }));

  if (activeFolder || targetInView) {
    // Unknown keeps the store's ids minus the ones just removed, the same
    // fallback the rows take on the next line.
    let nextSavedEmailIds = savedEmailIds ?? new Set([...(live.savedEmailIds || [])].filter(id => !removedKeys.has(id)));
    let nextLocalEmails = targetLocalEmails ?? (live.localEmails || []).filter(email => !isTargetRow(email) || !isRemoved(email));
    let viewPairs = [[accountId, mailbox]];

    if (targetInView) {
      const groups = new Map();
      if (live.mailboxScope?.paths && live.activeAccountId) {
        for (const path of live.mailboxScope.paths) groups.set(JSON.stringify([live.activeAccountId, path]), [live.activeAccountId, path]);
      }
      for (const email of liveRows) {
        const loc = rowLocation(email);
        if (loc?.mailbox && loc.mailbox !== 'UNIFIED') groups.set(JSON.stringify([loc.accountId, loc.mailbox]), [loc.accountId, loc.mailbox]);
      }
      groups.set(JSON.stringify([accountId, mailbox]), [accountId, mailbox]);
      viewPairs = [...groups.values()];

      const otherLocalEmails = (live.localEmails || []).filter(email => !isTargetRow(email));
      const remainingTargetEmails = targetLocalEmails ?? (live.localEmails || [])
        .filter(email => isTargetRow(email) && !isRemoved(email));
      nextLocalEmails = [
        ...otherLocalEmails,
        ...remainingTargetEmails.map(email => ({ ...email, _accountEmail: account?.email, _accountId: accountId, _mailbox: mailbox })),
      ];
      const refreshedSavedEmailIds = savedEmailIds ?? new Set();
      nextSavedEmailIds = new Set([...(live.savedEmailIds || []), ...refreshedSavedEmailIds]);
      // Keyed by folder, so only THIS folder's key goes: another folder's copy
      // of the same number is a different message and keeps its own entry.
      for (const uid of uids) {
        if (savedEmailIds != null && !refreshedSavedEmailIds.has(vaultKey(accountId, mailbox, uid))) {
          nextSavedEmailIds.delete(vaultKey(accountId, mailbox, uid));
        }
      }
    }

    const archivedEmailIds = deriveArchivedUnion(live.archivedEmailIds, viewPairs);
    useMailStore.setState({
      savedEmailIds: nextSavedEmailIds,
      archivedEmailIds,
      localEmails: nextLocalEmails,
      ...(readerStillNames ? READER_CLOSED : {}),
    });
    get().updateSortedEmails();
    return;
  }

  if (readerStillNames) {
    useMailStore.setState(READER_CLOSED);
  }
}


// ── what stays open after a delete ──
//
// Off by default (settings.behavior.afterDeleting): opening the next message
// the moment you delete one also marks it read, which is a decision the user
// opts into rather than inherits.
//
// On, it reads the list the user can actually SEE — with the unread filter on
// `sortedEmails` still holds every loaded message, and selecting one of those
// opens a row that is not on screen. Same reading as App.jsx's j/k step.
// Called before the rows are removed, because the open row is what places the
// cursor. The setting names a direction and whether only unread mail counts;
// "same account" matters in a list that spans accounts, and is the wish kept
// longest (nextAfterRemoval gives the last one up first).
export function openAfterDelete(state, isOpenRow, isRemoved) {
  const settings = useSettingsStore.getState();
  const rule = afterDeleteRule(settings.afterDeleteSelect);
  if (!rule) return null;
  const keyOf = (e) => selectionKey(e, state);
  const visible = visibleMail() ?? filterUnread(state.sortedEmails, state.unreadOnly, state.selectedEmailId, keyOf, state.unreadKeep);
  const account = settings.afterDeleteSameAccount ? rowIdentity(visible.find(isOpenRow), state)?.accountId : null;
  const prefer = [
    ...(account ? [(e) => rowIdentity(e, state)?.accountId === account] : []),
    ...(rule.unread ? [isUnread] : []),
  ];
  return nextAfterRemoval(visible, isOpenRow, isRemoved, { backward: rule.backward, prefer });
}


// ── one delete, every view ──
//
// A deleted message has to leave everything that shows it in the same paint:
// the rows of the list on screen, its count, the account's unread badge, the
// reader, and the unified folder cache switchUnifiedFolder repaints from. An
// undo has to put all of it back the same way. The single delete, the bulk
// delete and the undo each did a part of this by hand and each missed a
// different part: the bulk path in All Inboxes never closed the reader (it
// compared bare uids with a full key), the single path counted the row a round
// trip late, and none of them told the badge or the folder cache.
//
// A target is `{ accountId, mailbox, uid }`, and a row is matched by where it
// lives, never by its bare uid — the same key the tombstone filter uses.
const _targetId = ({ accountId, mailbox, uid }) => `${accountId}|${mailbox}|${uid}`;
// A row whose location cannot be resolved has no id, and so is no target's row:
// it used to be read as an INBOX row of its own account.
const _rowId = (e, state) => {
  const id = rowIdentity(e, state);
  return id && _targetId(id);
};
// The view a row was deleted from. An undo puts it back only into that one;
// any other view learns it from its reload.
const _viewId = (s) => viewId(s);

// ±1 on an account's INBOX badge per unread message leaving or coming back
// (unreadCounts). Never a recount from `emails`: in All Inboxes that holds a
// window of each account's cache, not its inbox. An INBOX list that IS the
// whole inbox recounts in updateSortedEmails right after, which wins.
function _shiftUnread(entries, sign) {
  void shiftInbox(entries, sign, 'unreadOnly');
}

// Switching unified folders repaints from this cache for five minutes; a row
// it still holds comes back on the next switch. Leaving All Inboxes clears it,
// so only a change made inside that view can leave it stale.
function _dropUnifiedFolderCache(state) {
  if (state.activeMailbox !== 'UNIFIED') return;
  import('./unifiedFolderCache')
    .then(({ clearUnifiedFolders }) => clearUnifiedFolders())
    .catch(error => console.warn('[messageMutations] Could not drop the unified folder cache:', error));
}

// The message a delete closed the reader on, with the view it was in.
function _anchorOf(live, removed, isOpen, view) {
  const email = removed.find(r => isOpen(r.row))?.row || live.selectedEmail || live.selectedThread?.lastEmail || null;
  return email ? { view, email } : null;
}

// Take `targets` off every view that shows them, now. `keys` are selection
// keys to untick beyond the rows found. Returns what an undo needs to put the
// rows back, and what the caller needs about the reader.
function _hideDeleted(useMailStore, targets, { keys = [] } = {}) {
  const live = useMailStore.getState();
  const ids = new Set(targets.map(_targetId));
  const gone = (e) => !!e && ids.has(_rowId(e, live));
  const view = _viewId(live);
  const removed = [...live.emails, ...live.sentEmails].filter(gone).map((row) => ({ ...rowIdentity(row, live), row, view }));
  const dropKeys = new Set([...keys, ...removed.map(r => selectionKey(r.row, live))]);
  // The open thread is a snapshot: take the message out of it, and close the
  // reader only when nothing is left (pruneSelectedThread).
  const threadUpdate = pruneSelectedThread(live, gone);
  const closes = threadUpdate
    ? threadUpdate.selectedThread === null
    : gone(live.selectedEmail) || targets.some(t => selectionStillNames(() => live, t));
  const isOpen = (e) => selectionKey(e, live) === live.selectedEmailId;
  const openNext = closes ? (openAfterDelete(live, isOpen, gone) ?? openAfterDelete(live, gone, gone)) : null;
  const emails = live.emails.filter(e => !gone(e));
  useMailStore.setState({
    deleteTombstones: new Set([...live.deleteTombstones, ...ids]),
    emails,
    sentEmails: live.sentEmails.filter(e => !gone(e)),
    totalEmails: Math.max(0, (live.totalEmails || 0) - (live.emails.length - emails.length)),
    selectedEmailIds: new Set([...live.selectedEmailIds].filter(k => !dropKeys.has(k))),
    selectedEmailSnapshots: retainSelectionSnapshots(live.selectedEmailSnapshots, [...live.selectedEmailIds].filter(k => !dropKeys.has(k))),
    ...(threadUpdate ?? (closes ? READER_CLOSED : {})),
    // The place the reader left in the list, for a j/k with nothing open: the
    // step goes on from the deleted message, not from the top again.
    ...(closes ? { readerAnchor: openNext ? null : _anchorOf(live, removed, isOpen, view) } : {}),
  });
  _shiftUnread(removed, -1);
  _dropUnifiedFolderCache(live);
  useMailStore.getState().updateSortedEmails();
  viewCountsStale();
  // Now, not after the round trip: the reader is empty from this paint, and a
  // message that appears seconds later reads as a bug.
  if (openNext) useMailStore.getState().selectEmail(selectionKey(openNext, live));
  return { removed, counted: live.emails.length > emails.length, closes, threadUpdate, openNext, before: live };
}

// The reverse, for rows `_hideDeleted` returned: back into the view they left,
// with their count and badge, and their tombstones lifted so they render.
// Returns the ones it put back.
function _reinsertRestored(useMailStore, restored) {
  const live = useMailStore.getState();
  const view = _viewId(live);
  const onScreen = new Set([...live.emails, ...live.sentEmails].map(e => _rowId(e, live)));
  const back = restored.filter(r => r.row && r.view === view && !onScreen.has(_targetId(r)));
  if (!back.length) return back;
  const tombstones = new Set(live.deleteTombstones);
  for (const r of back) tombstones.delete(_targetId(r));
  const toEmails = back.filter(r => !r.row._fromSentFolder).map(r => r.row);
  useMailStore.setState({
    deleteTombstones: tombstones,
    emails: [...live.emails, ...toEmails],
    sentEmails: [...live.sentEmails, ...back.filter(r => r.row._fromSentFolder).map(r => r.row)],
    totalEmails: (live.totalEmails || 0) + toEmails.length,
  });
  _shiftUnread(back, 1);
  _dropUnifiedFolderCache(live);
  useMailStore.getState().updateSortedEmails();
  viewCountsStale();
  return back;
}

// An undo whose move is still on the wire, and the uids the last undo retired.
// A delete aimed at a row it put back — while the move runs, or from a caller
// that still holds the row it was handed before — waits for it, then
// addresses the uid the server gave the message: the old one names nothing.
// ponytail: only the last undo's uids, like the undo slot itself.
let _restoreInFlight = null;
const _restoredUids = new Map(); // `account|mailbox|old uid` -> new uid

// `key` re-pointed at the new uid in `newUids`, when it names a retired one.
// `retired` (the tombstones) limits that to a uid this session actually
// retired and still hides.
function _restoredKey(key, newUids, accountId, mailbox, retired = null) {
  const p = _parseSelKey(key);
  const id = _targetId({ accountId: p.accountId ?? accountId, mailbox: p.mailbox ?? mailbox, uid: p.uid });
  const nu = newUids.get(id);
  if (nu == null || (retired && !retired.has(id))) return key;
  return p.accountId ? _selKey({ _accountId: p.accountId, _mailbox: p.mailbox, uid: nu }) : nu;
}

/**
 * The uid (or selection key) to address a message by NOW. An undo puts rows
 * back under the uid the delete retired and only learns the new one when its
 * MOVE answers; a click, a prefetch, a flag or a move aimed at such a row in
 * that window addresses a uid the server no longer holds — the fetch proves it
 * "gone" and prunes the row, the write is silently lost. Every path that sends
 * a uid to the server asks here first.
 *
 * `accountId`/`mailbox` place a bare uid; a full key names its own. With no
 * undo on the wire this answers synchronously (no await, no microtask);
 * otherwise it answers with a promise that settles when the undo does.
 */
export function keyAfterUndo(get, key, accountId, mailbox) {
  if (_restoreInFlight) return _restoreInFlight.then(() => keyAfterUndo(get, key, accountId, mailbox));
  return _restoredUids.size ? _restoredKey(key, _restoredUids, accountId, mailbox, get().deleteTombstones) : key;
}

// keyAfterUndo over a list, for the paths that take selection keys.
async function _keysAfterUndo(get, keys) {
  if (_restoreInFlight) await _restoreInFlight;
  return keys.map(k => keyAfterUndo(get, k, get().activeAccountId, get().activeMailbox));
}


// ── deleteMessages: the one app delete workflow ──
//
// deleteEmailFromServer (one message, from a row, the reader or a key) and
// deleteSelectedFromServer (the ticked selection) both run this. They used to
// be two near-copies of the same loop — journal first, hide the rows, send,
// retry, reconcile — and drifted apart in the places they still differ. Those
// differences are not unified here: each is a named field of the two option
// sets below.
//
// The journal and the retries are the daemon's (src-daemon/src/delete_queue.rs):
// one `delete_queue.submit` per (account, folder), which journals the delete
// before it sends a thing, retries it on its own schedule, and answers each uid
// `landed`, `queued` (still owed: its replay worker keeps sending it, with or
// without a window, and `delete-queue-landed` says when it lands) or `dropped`
// (refused for good). Only what the daemon cannot queue is sent from here: a
// Graph account's delete and a local-only copy.

// A local-only message's vault file. `bin`: it is the only copy, so the daemon
// keeps it in the deleted-mail bin first, or refuses.
async function _deleteLocalOnly({ accountId, mailbox, uid }) {
  try {
    await send('maildir_delete', { accountId, mailbox, uid, bin: true });
  } catch (e) {
    throw binCaptureError(e);
  }
}

// How the selection's delete runs (the default).
const SELECTION_DELETE = Object.freeze({
  tag: '[deleteSelectedFromServer]',
  // `_resolveKeyContext` over search rows + emails + sentEmails, and the keys
  // are the selection's: the hide unticks them.
  resolve: 'selection',
  // Offline no Graph delete is sent: its row stays hidden by its tombstone with
  // nothing queued. (A queued delete is always submitted: the daemon's gate
  // holds its send.)
  offline: 'all',
  // A refusal nothing will retry (Graph, local-only, or one the queue refused for good)
  // puts its row back and says so in the store error; the call does not throw.
  onFailure: 'report',
  // One prune per (account, folder), one list reload, then the surviving vault
  // copies come back; the undo slot is always written.
  reconcile: 'batch',
  noGraphId: (uid) => tr('errors.noGraphIdForUid', { uid }),
  // A Graph account's targets go as one journalled `graph_delete_messages`
  // per (account, folder) (_sendGraphDeletes), not one call per message.
  graphBatch: true,
});

// How deleteEmailFromServer's delete runs.
const ONE_DELETE = Object.freeze({
  tag: '[deleteEmail]',
  // Explicit (account, folder) when the caller names one, else the key, else
  // the view; a missing account logs and deletes nothing.
  resolve: 'one',
  // Offline a Graph delete is still sent.
  offline: 'sent',
  // A failure nothing will retry (Graph, local-only, refused for good) puts the
  // row back — and the open thread, and reloads the folder — then throws.
  onFailure: 'throw',
  // applyServerRemoval per message; the undo slot only when something was
  // deleted, and not under `skipRefresh`.
  reconcile: 'each',
  noGraphId: () => tr('errors.noGraphIdDelete'),
  // One message, sent and answered here: a failure is thrown at the caller,
  // so nothing is journalled to retry behind its back.
  graphBatch: false,
});

const _where = ({ accountId, mailbox, uid }) => ({ accountId, mailbox, uid });
const OFFLINE = Symbol('offline');
const LOCAL = Symbol('local');
// A queued uid still owed after its submit answered.
const QUEUED = Symbol('queued');
// A queued uid the server no longer had: done, with nothing to undo.
const GONE = Symbol('gone');
// The drop reason the daemon gives a uid the user cancelled (Settings).
const CANCELLED = 'cancelled';

/**
 * Delete `targets` from the server (or the vault, for a local-only copy).
 *
 * `targets` are `{ key }` — a uid or selection key — plus, for the one-message
 * shape, an explicit `accountId`/`mailbox`. Waits for an undo still moving a
 * message back and addresses the uid it has now (keyAfterUndo). Each (account,
 * folder) is submitted to the daemon's delete queue before any row leaves the
 * list; offline the daemon journals it and its replay worker sends it later.
 * Returns the addressable outcomes, the records setDeleteUndo takes.
 *
 * `opts.skipRefresh`: the caller is deleting a set piecemeal and fills the
 * undo slot itself. The rest of `opts` is SELECTION_DELETE / ONE_DELETE.
 */
export async function deleteMessages(targets, opts = {}) {
  const how = { ...SELECTION_DELETE, ...opts };
  const skipRefresh = !!opts.skipRefresh;
  const { useMailStore } = await import('./boundStore');

  await _restoreInFlight;
  const state = useMailStore.getState();
  const isUnified = spansMailboxes(state);
  const ctxs = await _resolveDeleteTargets(targets, state, how);
  if (!ctxs.length) return { outcomes: [] };

  // The daemon journals each group before it sends anything, so the request
  // goes out before any row leaves the list: from the moment the app shows a
  // completed delete, the daemon has it, or is about to answer that it cannot.
  // The answer comes after the daemon's first send round: a uid it still
  // retries is answered `queued` and lands later on `delete-queue-landed`, so
  // one stuck uid never holds the rest of the batch.
  const queued = ctxs.filter(c => c.queued);
  const release = _holdSubmitted(queued.map(c => c.tombstone));
  // The undo slot this call files, kept with each uid still owed so a late
  // landing joins it rather than replacing it (onDeleteQueueLanded); one that
  // lands before the slot is filed waits in `late` and is filed with it.
  // `skipRefresh` callers file their own slot: theirs is not tracked.
  const batch = skipRefresh ? null : { slotId: null, outcomes: [], filed: false, late: [] };
  let hidden;
  let sent;
  let heldLandings = [];
  // From the hold on, every exit lets go of it.
  try {
    const answers = _submitGroups(_deleteGroups(queued, state));

    // Offline only what the daemon does not queue waits here (a Graph delete,
    // under the selection's rules); nothing below may claim it happened.
    const online = useConnectivityStore.getState().online;
    const waitsOffline = () => !online && how.offline === 'all';

    // Remove from the UI now. Live, not `state`: a message opened or a row
    // ticked across the awaits above is the user's (_hideDeleted reads live),
    // and a view switched to keeps its rows — rows are matched by where they
    // live. The tombstone stops a stale header cache re-rendering the row.
    hidden = _hideDeleted(useMailStore, ctxs.map(_where),
      how.resolve === 'selection' ? { keys: ctxs.map(c => c.key) } : {});
    // The result list is not `emails` — it needs telling separately.
    await pruneSearchResults(ctxs.map(c => ({ ..._where(c),
      messageId: c.row?.messageId ?? state.selectedEmailSnapshots?.get(c.key)?.messageId ?? null })));

    sent = await _sendDeletes(useMailStore, ctxs, { how, hidden, waitsOffline, isUnified, batch, answers: await answers });
  } catch (error) {
    if (batch) batch.filed = true;
    throw error;
  } finally {
    heldLandings = release();
  }
  // A reconcile that throws still lets a late landing of this call settle on
  // its own (`filed`), rather than wait for a slot that is never filed.
  try {
    // Landed while this call held them, after their answer said `queued`:
    // settled now, before the slot is filed, so they join it.
    // One that throws (its list reload) must not skip this call's own
    // reconcile and undo below.
    for (const payload of heldLandings) {
      try {
        await onDeleteQueueLanded(payload);
      } catch (error) {
        console.warn('[deleteMessages] Could not settle a delete that landed while it was sent:', error);
      }
    }
    if (how.reconcile === 'each') {
      for (const c of sent.settled) {
        await applyServerRemoval(c.uid, {
          accountId: c.accountId, mailbox: c.mailbox, isUnified, skipRefresh,
          // The optimistic paint already took the row off the count.
          counted: hidden.counted,
          // Never over a message this delete just opened.
          clearSelection: hidden.closes && !hidden.threadUpdate && !hidden.openNext,
          // No server copy was ever there to delete: nothing to stamp gold.
          deletedByUs: !c.localFolder,
        });
      }
      // `skipRefresh` callers collect the outcomes and fill the slot once
      // themselves. A delete still owed or refused settles nothing here, and an
      // outcome exists exactly where something is addressable — never for a
      // local-only row, a message already gone or a Graph delete (it lands in
      // Deleted Items, so "deleted permanently" would be a false claim, and there
      // is no uid to restore by).
      if (!skipRefresh && (sent.settled.length || batch.late.length)) await _fileBatchUndo(batch, sent.outcomes);
    } else {
      await _reconcileBatch(useMailStore, state, { isUnified, prunes: sent.prunes, surviving: sent.surviving });
      // One slot for the whole batch.
      if (!skipRefresh) await _fileBatchUndo(batch, sent.outcomes);
    }
  } finally {
    if (batch) batch.filed = true;
  }

  return { outcomes: sent.outcomes };
}

// Each target, placed: its uid, account and folder, the row that carries its
// local-only proof, and whether the daemon's queue takes it. Re-pointed first at the uid
// an undo gave a message it put back (keyAfterUndo).
async function _resolveDeleteTargets(targets, state, how) {
  const rekeyed = (t) => (_restoredUids.size
    ? _restoredKey(t.key, _restoredUids, t.accountId ?? state.activeAccountId,
      t.mailbox ?? state.activeMailbox, state.deleteTombstones)
    : t.key);
  let place;
  if (how.resolve === 'one') {
    place = (t) => _resolveOneDelete({ ...t, key: rekeyed(t) }, state);
  } else {
    const allEmails = [...(await _searchRows()), ...state.emails, ...state.sentEmails];
    const emailMap = new Map(allEmails.map(e => [selectionKey(e, state), e]));
    place = (t) => {
      const { uid, accountId, mailbox, account, emailObj } = _resolveKeyContext(rekeyed(t), state, emailMap);
      return { uid, accountId, mailbox, account, row: emailObj };
    };
  }
  const ctxs = [];
  for (const t of targets) {
    const placed = place(t);
    if (!placed) continue;
    const { accountId, mailbox, account, row } = placed;
    // Local-only messages (a sent copy that never reached the server, a staged
    // row) live only in Maildir + local-index; a vault-only folder's message
    // (an MBOX import) was never on a server either. Both go to the deleted
    // bin, never to the server, which would error on the pseudo-uid while the
    // entry re-hydrated on the next loadEmails.
    const localFolder = isLocalMailbox(state.localFolders, accountId, mailbox);
    const localOnly = row?.source === 'local-only' || row?._localStaged === true || localFolder;
    ctxs.push({
      ...placed,
      key: t.key,
      tombstone: `${accountId}|${mailbox}|${placed.uid}`,
      localFolder,
      localOnly,
      // Graph is not queued (the daemon refuses it): its selection delete is
      // journalled here with the Graph ids it is addressed by, and replayOps
      // sends what is still owed (_sendGraphDeletes). A local-only row has no
      // server delete to replay.
      queued: !!account && !isGraphAccount(account) && !localOnly,
    });
  }
  return ctxs;
}

// deleteEmailFromServer's placement of one key: an explicit (account, folder)
// that must agree with the key, a unified key, a full key in a single folder's
// list, else the view. Null (logged) when the account is unknown.
function _resolveOneDelete({ key: uid, accountId: explicitAccountId = null, mailbox: mailboxOverride = null }, state) {
  const isUnified = spansMailboxes(state);
  const explicitScope = explicitAccountId != null;
  const parsedKey = explicitScope ? _parseSelKey(uid) : null;
  if (explicitScope && (!mailboxOverride || mailboxOverride === 'UNIFIED'
    || !state.accounts?.some(account => account.id === explicitAccountId)
    || (parsedKey.accountId && parsedKey.accountId !== explicitAccountId)
    || (parsedKey.mailbox && parsedKey.mailbox !== mailboxOverride))) {
    throw new Error(tr('errors.unresolvedUnifiedRow', { key: uid }));
  }
  const unified = !explicitScope && isUnified ? requireUnifiedContext(uid, state) : null;
  // Every list keys its rows by the full key (selectionKey), including a merged
  // Sent copy or a Sent message opened from a pinned follow-up reminder, whose
  // key App.jsx's keyboard delete hands over as it is. A bare uid (a legacy
  // caller) means the open folder. Read as a bare uid, a full key was once
  // journalled as a delete in the open folder.
  const ownKey = !explicitScope && !isUnified ? _parseSelKey(uid) : null;
  const keyed = ownKey?.accountId && ownKey?.mailbox
    && state.accounts?.some(account => account.id === ownKey.accountId) ? ownKey : null;
  const accountId = explicitAccountId || unified?.accountId || keyed?.accountId || state.activeAccountId;
  const rawMb = mailboxOverride || unified?.mailbox || keyed?.mailbox || state.activeMailbox;
  const mailbox = rawMb === 'UNIFIED' ? 'INBOX' : rawMb;
  const account = state.accounts.find(a => a.id === accountId);
  if (!account) { console.error('[deleteEmail] No account found for', accountId); return null; }

  // The uid the server knows. In a spanning view the argument is a whole
  // selection key ("acct:INBOX:7"), and everything below — the row lookup, the
  // journal, the tombstone, the network call, the custody stamp — addresses a
  // message by number inside one (account, mailbox).
  const realUid = parsedKey?.uid ?? unified?.uid ?? keyed?.uid ?? uid;

  // The row that proves a message local-only, matched by where it lives
  // (sameMessage): its uid, account and folder, the folder being the mailbox
  // override when one aims the delete elsewhere than the view. Keyed by the
  // raw argument it matches no row in a spanning view, and a bare uid matched
  // any other folder's or account's row carrying that number — a staged Sent
  // copy then made the delete of an INBOX message a vault delete.
  const row = [...(state.emails || []), ...(state.sentEmails || []), ...(state.localEmails || [])]
    .find(e => sameMessage(e, { accountId, mailbox, uid: realUid }, state));
  return { uid: realUid, accountId, mailbox, account, row };
}

// The queued targets per (account, folder), each with the `arg` Settings lists
// the entry by (subjects and senders, `_queuedList`) and the folder generation
// its rows were read in (`_shownGeneration`).
function _deleteGroups(ctxs, state) {
  const groups = new Map();
  for (const { uid, accountId, mailbox, row } of ctxs) {
    const groupKey = `${accountId}|${mailbox}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { accountId, mailbox, uids: [], rows: [] });
    groups.get(groupKey).uids.push(uid);
    groups.get(groupKey).rows.push(row);
  }
  return [...groups.values()].map(({ rows, ...g }) => ({ ...g, arg: _queuedList(g, state), shownUidValidity: _shownGeneration(rows, g.accountId, g.mailbox) }));
}

// The one UIDVALIDITY every row of a group was read in, or null when a row
// has none or they disagree. The daemon refuses a delete whose rows are from
// another generation than its cache holds; it can never let one through.
function _shownGeneration(rows, accountId, mailbox) {
  if (!rows.length || rows.some(row => !row)) return null;
  const v = coherentNativeIdentity(rows, accountId, mailbox)?.uidValidity;
  return Number.isInteger(v) && v > 0 ? v : null;
}

// One submit per group, all at once. Resolves to each uid's answer by target
// id: `{ landed }`, `{ queued: true, refused? }` (`refused`: the reason the
// server gave its last send, when it was refused rather than unsent) or
// `{ dropped }` (a reason, or the error of a submit that failed as a call: no
// daemon, or one it refused before journalling, so nothing says it kept the
// delete and the row comes back).
async function _submitGroups(groups) {
  const answers = new Map();
  await Promise.all(groups.map(async (g) => {
    const id = (uid) => _targetId({ ...g, uid });
    // When the user asked: a slow reply must not make the delete look newer
    // than an action taken while it was on its way.
    const asked = Date.now();
    let reply;
    try {
      reply = await api.deleteQueueSubmit({ accountId: g.accountId, mailbox: g.mailbox, uids: g.uids },
        { mode: 'auto', bin: true, arg: g.arg, ...(g.shownUidValidity ? { shownUidValidity: g.shownUidValidity } : {}) });
    } catch (error) {
      for (const uid of g.uids) answers.set(id(uid), { dropped: error });
      return;
    }
    for (const landed of reply?.landed || []) answers.set(id(landed.uid), { landed });
    for (const uid of reply?.queued || []) answers.set(id(uid), { queued: true, asked });
    for (const { uid, reason } of reply?.refused || []) {
      if (answers.get(id(uid))?.queued) answers.set(id(uid), { queued: true, asked, refused: reason });
    }
    for (const { uid, reason } of reply?.dropped || []) answers.set(id(uid), { dropped: reason });
    // A uid the reply does not name is owed as far as anyone can tell.
    for (const uid of g.uids) if (!answers.has(id(uid))) answers.set(id(uid), { queued: true, asked });
  }));
  return answers;
}

// Settle every target: the daemon's answer for a queued one, one direct send
// for the rest. A queued uid still owed stays hidden; one refused for good, and
// an unqueued delete that failed, comes back (`how.onFailure`).
async function _sendDeletes(useMailStore, ctxs, { how, hidden, waitsOffline, isUnified, batch, answers }) {
  const get = () => useMailStore.getState();
  const invoke = window.__TAURI__?.core?.invoke;
  const outcomes = [];
  const settled = [];
  // Batch reconcile only: server-deleted uids per (account, mailbox) for the
  // header sidecar prune, and the tombstones to lift once the server delete
  // landed AND the message still has a surviving local (archived) copy on
  // disk — those rows must re-render as "Local only" rather than staying
  // hidden for the rest of the session.
  const prunes = new Map();
  const surviving = new Set();
  let lastError = null;
  // The first reason a still-owed uid was refused for: said once, below.
  let notYet = null;
  // A Graph account's targets, all sent before the loop below settles them.
  const graphAnswers = how.graphBatch
    ? await _sendGraphDeletes(ctxs.filter(c => !c.queued && !c.localOnly && c.account && isGraphAccount(c.account)), { how, waitsOffline, state: get() })
    : new Map();

  for (const c of ctxs) {
    try {
      const answer = c.queued ? answers.get(c.tombstone) : undefined;
      const graphAnswer = graphAnswers.get(c.tombstone);
      // Journalled and refused: the replay sends it again. The row comes back
      // meanwhile, and one warning says it is not deleted yet.
      if (graphAnswer?.failed !== undefined) {
        _putBack(useMailStore, hidden, c, { reopen: false, isUnified });
        notYet ??= graphAnswer.failed;
        continue;
      }
      if (graphAnswer?.error) throw graphAnswer.error;
      let result;
      if (c.queued) result = _answered(c, answer, hidden, batch);
      else if (graphAnswer) result = graphAnswer.offline ? OFFLINE : undefined;
      else result = await _sendDirect(c, { how, waitsOffline, invoke });
      if (result === QUEUED && answer?.refused && !_transientRefusal(answer.refused)) notYet ??= answer.refused;
      if (result === OFFLINE || result === QUEUED) continue;
      if (result && result !== LOCAL && result !== GONE) outcomes.push(result);
      if (how.reconcile === 'each') {
        settled.push(c);
      } else if (result !== LOCAL) {
        await _noteLandedForBatch(c, { prunes, surviving, isUnified, get });
      }
    } catch (e) {
      // A cancel the user made in Settings: the row is theirs again, quietly.
      if (e?.reason === CANCELLED) {
        _putBack(useMailStore, hidden, c, { reopen: false, isUnified });
        continue;
      }
      console.error(`${how.tag} FAILED to delete UID ${c.uid} from "${c.mailbox}":`, e);
      // Nothing anywhere will finish it (a Graph or local-only delete that
      // failed, a delete the queue refused for good): the row comes back, or
      // it would vanish for good with nothing owed.
      _putBack(useMailStore, hidden, c, { reopen: how.onFailure === 'throw', isUnified });
      if (how.onFailure === 'throw') throw e;
      lastError = e;
    }
  }
  // What nothing will finish is said first. A queued delete is retried by the
  // daemon until it lands, and Settings lists it meanwhile; one the server
  // refused says once why it is not deleted yet, never per uid.
  if (lastError) _reportDeleteFailure(lastError);
  else if (notYet) await _reportNotDeletedYet(notYet);
  return { outcomes, settled, prunes, surviving };
}

// Graph ids per call: the daemon paces the messages of one call itself.
const GRAPH_DELETE_CHUNK = 200;

// A Graph account's selection delete: one `graph_delete_messages` per
// (account, folder), in chunks, each folder journalled first
// (`arg: { graph, ids }`, the ids the replay addresses it by) and cleared by
// its entry id as uids land. The daemon queue does not take Graph, so the
// journal is the app's and replayOps sends what is still owed. Answers each
// target by tombstone: `{ landed }`, `{ offline }` (journalled, nothing sent),
// `{ failed: reason }` (journalled, still owed) or `{ error }` (no Graph id
// online: nothing journalled, the delete did not happen).
async function _sendGraphDeletes(ctxs, { how, waitsOffline, state }) {
  const answers = new Map();
  const groups = new Map();
  for (const c of ctxs) {
    const key = `${c.accountId}|${c.mailbox}`;
    if (!groups.has(key)) groups.set(key, { accountId: c.accountId, mailbox: c.mailbox, account: c.account, ctxs: [] });
    groups.get(key).ctxs.push(c);
  }
  await Promise.all([...groups.values()].map(async ({ accountId, mailbox, account, ctxs: group }) => {
    const offline = waitsOffline(group[0]);
    const ids = {};
    for (const c of group) {
      // Offline only what this computer already knows: a relist would go to
      // the network. A uid journalled with no id is resolved at replay.
      const graphId = await resolveGraphMessageId(accountId, mailbox, c.uid, offline ? { row: c.row } : { row: c.row, account });
      if (graphId) ids[c.uid] = graphId;
      // A Graph id we cannot establish means the delete did not happen:
      // never reported as done, or the row went away and the message sat on
      // the server until the next reload put it back.
      else if (!offline) answers.set(c.tombstone, { error: new Error(how.noGraphId(c.uid)) });
    }
    const owed = group.filter(c => !answers.has(c.tombstone));
    if (!owed.length) return;
    const uids = owed.map(c => c.uid);
    const entry = { op: 'delete', accountId, mailbox, uids, arg: { ..._queuedList({ accountId, mailbox, uids }, state), graph: true, ids } };
    // Each entry's id names it to its own clear (another delete can share its arg).
    const id = await db.queueOp(entry);
    if (offline) {
      // Not written down, nothing will ever send it: the delete did not happen.
      for (const c of owed) answers.set(c.tombstone, id == null ? { error: new Error(tr('errors.daemonUnavailable')) } : { offline: true });
      return;
    }
    for (let i = 0; i < owed.length; i += GRAPH_DELETE_CHUNK) {
      const chunk = owed.slice(i, i + GRAPH_DELETE_CHUNK);
      const items = chunk.map(c => ({ uid: c.uid, messageId: ids[c.uid] }));
      let reply;
      try {
        // A call that fails as a whole (no daemon, no token yet) goes again
        // quietly; what the daemon answered per message does not.
        reply = await _withQuietRetries(() => api.graphDeleteMessages(account, { accountId, mailbox, items }));
      } catch (error) {
        const reason = error?.message || String(error);
        for (const c of chunk) answers.set(c.tombstone, id == null ? { error } : { failed: reason });
        continue;
      }
      const done = new Set((reply?.done || []).map(Number));
      const why = new Map((reply?.failed || []).map(f => [Number(f.uid), f.error]));
      const landed = [];
      for (const c of chunk) {
        if (done.has(Number(c.uid))) {
          landed.push(c.uid);
          answers.set(c.tombstone, { landed: true });
        } else {
          // Not named as done: not done, whatever else the reply says.
          const reason = String(why.get(Number(c.uid)) || 'errors.flagNotConfirmed');
          answers.set(c.tombstone, id == null ? { error: new Error(tErr(reason)) } : { failed: reason });
        }
      }
      if (landed.length) await db.clearOps({ id, ...entry, uids: landed });
    }
  }));
  return answers;
}

// A busy account passes on its own: the daemon's next round usually sends it,
// and the reply comes after the first round, so it is not worth a warning.
// So does a dropped socket (the pool's `is_connection_lost` wording): the next
// round signs in again.
const _transientRefusal = (reason) => /^E_BIN_CAPTURE:busy(:|$)/.test(String(reason))
  || /connection (lost|reset|aborted|closed|was aborted)|os error 1005[34]|broken pipe|unexpected end of file|not connected/i.test(String(reason));

// A queued target's answer: its undo record when it landed, GONE when the
// server no longer had it, QUEUED while it is owed. Throws a refusal for good,
// in the app's words (`reason` keeps the daemon's code).
function _answered(c, answer = { queued: true }, hidden, batch = null) {
  const shown = hidden.removed.find(r => _targetId(r) === c.tombstone);
  const kept = { messageId: c.row?.messageId ?? null, row: shown?.row ?? null, view: shown?.view ?? null };
  if (answer.dropped !== undefined) {
    _owedIds.delete(c.tombstone);
    const reason = answer.dropped instanceof Error ? answer.dropped.message : String(answer.dropped);
    const error = new Error(tErr(reason));
    error.reason = reason;
    throw error;
  }
  const heldLanding = _landedWhileHeld.get(c.tombstone);
  if (answer.queued) {
    // The daemon's own later round, another submit or the replay worker landed
    // it while this call still held it: that landing is its answer, settled
    // here once (a second holder finds it used).
    if (heldLanding) {
      _owedIds.delete(c.tombstone);
      // Nothing of it is owed now: an earlier submit's row must not let a
      // repeat of the event file a second undo slot.
      _owedRows.delete(c.tombstone);
      const first = !heldLanding.used;
      heldLanding.used = true;
      if (!first || heldLanding.landed.kind !== 'deleted') return GONE;
      return _landedOutcome(c, heldLanding.landed, kept);
    }
    // Owed: the row stays hidden by its tombstone until `delete-queue-landed`
    // settles it, with what its undo needs kept until then.
    _owedIds.add(c.tombstone);
    // When this window asked (sent, not answered): a later landing never takes
    // the undo slot from an action newer than the click.
    _owedRows.set(c.tombstone, { ...kept, at: answer.asked ?? Date.now(), batch });
    return QUEUED;
  }
  _owedIds.delete(c.tombstone);
  // The reply's own landing: an event for it while held is this one.
  if (heldLanding) heldLanding.used = true;
  // Its `delete-queue-landed` travels on the event stream, not with this
  // reply, and can come after it: that one is already settled here.
  _settledByReply.set(c.tombstone, Date.now());
  if (answer.landed.kind === 'gone') return GONE;
  return _landedOutcome(c, answer.landed, kept);
}

// The undo record for a delete the daemon landed: where it went, so a caller
// can offer an undo instead of a SEARCH — both null for a permanent delete,
// and for a server that reported no COPYUID, never a guessed uid.
function _landedOutcome({ account, accountId, mailbox, uid }, landed, { messageId, row, view }) {
  return {
    account, accountId, mailbox, uid,
    trash: landed.trash ?? null, trashUid: landed.trashUid ?? null,
    // Its copy in the daemon's deleted-mail bin, when it kept one.
    binId: landed.binId ?? null,
    // The only handle left when the server reports no COPYUID — same fallback
    // the move undo uses. See setDeleteUndo.
    messageId,
    // What an undo puts back on screen before its move goes out.
    row, view,
  };
}

// What the daemon does not queue, sent from here: OFFLINE when it waits, LOCAL
// for a vault-only copy, undefined for a Graph delete. A Graph refusal is
// retried on QUIET_RETRY's schedule; what still fails is thrown, and the row
// comes back.
async function _sendDirect(c, { how, waitsOffline, invoke }) {
  const { uid, accountId, mailbox, account } = c;
  if (c.localOnly) {
    if (invoke) {
      await _deleteLocalOnly({ accountId, mailbox, uid });
      await send('local_index_remove', { accountId, mailbox, uid });
    }
    return LOCAL;
  }
  // The row is already hidden by its tombstone, with nothing queued.
  if (waitsOffline(c)) return OFFLINE;
  // A Graph id we cannot establish means the delete did not happen: thrown,
  // never reported as done, or the row went away and the message sat on the
  // server until the next reload put it back.
  const graphId = await resolveGraphMessageId(accountId, mailbox, uid, { row: c.row, account });
  if (!graphId) throw new Error(how.noGraphId(uid));
  await _withQuietRetries(() => api.graphDeleteMessage(account, graphId, { accountId, mailbox, uid }));
  return undefined;
}

// ── the daemon's delete queue, as the app sees it ──
//
// The daemon owns every queued delete (src-daemon/src/delete_queue.rs). The
// app keeps only what it needs to render: which rows the queue still owes
// (their tombstones), what an undo needs for a delete that lands later, and
// which uids a submit it is awaiting holds (that submit's own reply settles
// them, so its events must not settle them twice).
const _owedIds = new Set();        // target ids the queue owes, as last seen
const _owedRows = new Map();       // target id -> { messageId, row, view, at } of this window's own queued submit
const _held = new Map();           // target id -> awaited submits holding it
// Held target ids an event said landed: `{ accountId, mailbox, landed, used }`.
// The holder's own answer settles it from this payload (`_answered`), or, when
// it was already answered `queued`, the hold's release does (`_holdSubmitted`).
// `used`: one of them has settled it, so no other settles it twice.
const _landedWhileHeld = new Map();
// Target ids a submit's reply landed, until their own `delete-queue-landed`
// (which can arrive after the reply) has been seen. A minute at most.
const _settledByReply = new Map();
const SETTLED_BY_REPLY_MS = 60_000;

/** Test seam: forget what the window remembers about the queue. */
export function __resetDeleteQueueForTests() {
  _owedIds.clear();
  _owedRows.clear();
  _held.clear();
  _landedWhileHeld.clear();
  _settledByReply.clear();
  _relisting = null;
  _relistAgain = false;
}

function _wasSettledByReply(id) {
  const now = Date.now();
  for (const [key, at] of _settledByReply) if (now - at > SETTLED_BY_REPLY_MS) _settledByReply.delete(key);
  return _settledByReply.delete(id);
}

function _holdSubmitted(ids) {
  for (const id of ids) {
    _held.set(id, (_held.get(id) || 0) + 1);
    // A new submit of the id is what its next landing answers.
    _settledByReply.delete(id);
  }
  // Lets go, and answers the landings that came for a uid this window had
  // already been told was `queued` (it waits in `_owedRows`): nothing else will
  // settle them, as their event was seen while held. `delete-queue-landed`
  // payloads, for `onDeleteQueueLanded`.
  return () => {
    const late = new Map();
    for (const id of ids) {
      const n = (_held.get(id) || 1) - 1;
      if (n > 0) {
        _held.set(id, n);
        continue;
      }
      _held.delete(id);
      const landing = _landedWhileHeld.get(id);
      _landedWhileHeld.delete(id);
      if (!landing || landing.used || !_owedRows.has(id)) continue;
      landing.used = true;
      const key = `${landing.accountId}|${landing.mailbox}`;
      if (!late.has(key)) late.set(key, { accountId: landing.accountId, mailbox: landing.mailbox, landed: [] });
      late.get(key).landed.push(landing.landed);
    }
    return [...late.values()];
  };
}

// File `outcomes` (and what of the batch landed before this) as one delete's
// undo slot and remember it on `batch`, so a uid of that call landing later
// can join the slot while it is still there.
async function _fileBatchUndo(batch, outcomes) {
  const all = [...outcomes, ...batch.late];
  batch.filed = true;
  batch.late = [];
  // The slot setDeleteUndo set, as it set it: never one another action put
  // there while this awaited.
  const filed = await setDeleteUndo(all);
  if (filed) {
    batch.slotId = filed.id;
    batch.outcomes = all;
  }
}

// Whether the list on screen shows (account, folder).
function _showsFolder(s, accountId, mailbox) {
  if (s.activeMailbox === 'UNIFIED') return String(mailbox).toUpperCase() === 'INBOX';
  if (s.activeAccountId !== accountId) return false;
  const root = s.mailboxScope?.root;
  return s.activeMailbox === mailbox || (!!root && (mailbox === root || String(mailbox).startsWith(`${root}/`) || String(mailbox).startsWith(`${root}.`)));
}

function _withoutTombstones(ids) {
  const before = nativePurgeStore.getState().deleteTombstones;
  if (![...ids].some(id => before.has(id))) return false;
  nativePurgeStore.setState({ deleteTombstones: new Set([...before].filter(id => !ids.has(id))) });
  return true;
}

/**
 * `delete-queue-landed {accountId, mailbox, landed}`: the daemon deleted these
 * (a submit's round, or its replay worker) and has already pruned their header
 * rows and stamped custody. Their tombstones lift, a delete that lands after
 * its submit answered `queued` gets its undo (joining the slot its own call
 * filed for the rest of its batch, while that slot holds), and the folder on
 * screen reloads. A uid a submit this app is still awaiting is left to that
 * submit. The daemon answers a submit after its first round when a uid is
 * still being retried, so one stuck uid lands here and never holds its batch.
 */
export async function onDeleteQueueLanded(payload) {
  const { accountId, mailbox, landed = [] } = payload || {};
  if (!accountId || !mailbox || !landed.length) return;
  const mine = [];
  for (const l of landed) {
    const id = _targetId({ accountId, mailbox, uid: l.uid });
    if (_held.has(id)) {
      if (!_landedWhileHeld.has(id)) _landedWhileHeld.set(id, { accountId, mailbox, landed: l, used: false });
    } else if (!_wasSettledByReply(id)) mine.push({ id, landed: l });
  }
  if (!mine.length) return;
  const ids = new Set(mine.map(m => m.id));
  for (const id of ids) _owedIds.delete(id);
  _withoutTombstones(ids);
  const account = nativePurgeStore.getState().accounts?.find(a => a.id === accountId) ?? null;
  // The undo slot is the user's last action. Only a delete this window
  // submitted and still remembers (used once: a repeated event finds nothing)
  // may take it: never an earlier session's entry, the bulk tool's leftover,
  // or over an action newer than the submit.
  const slot = nativePurgeStore.getState().undo;
  const newerAction = (asked) => !!slot && !String(slot.labelKey || '').startsWith('undo.deleted') && (slot.at ?? 0) >= asked;
  // The slot the uid's own call filed for what landed with its reply, while
  // it is still the slot: the late one joins it, or the undo of the rest of
  // that batch would be gone.
  const ownSlot = (kept) => (kept.batch?.slotId != null && kept.batch.slotId === slot?.id ? kept.batch : null);
  let joins = null;
  const outcomes = [];
  for (const { id, landed: l } of mine) {
    const kept = _owedRows.get(id);
    _owedRows.delete(id);
    if (!kept || l.kind !== 'deleted') continue;
    const own = ownSlot(kept);
    const unfiled = kept.batch && !kept.batch.filed;
    if (!own && !unfiled && newerAction(kept.at)) continue;
    const outcome = _landedOutcome({ account, accountId, mailbox, uid: l.uid }, l, kept);
    // Only what an undo can address, or a delete that really was permanent: a
    // move to Trash with no COPYUID and no Message-ID would otherwise read as
    // "deleted permanently", which it is not.
    const addressable = outcome.trashUid != null || (outcome.trash && outcome.messageId) || outcome.binId;
    if (!addressable && outcome.trash != null) continue;
    // Its call is still reconciling the reply: filed with that slot.
    if (unfiled) {
      kept.batch.late.push(outcome);
      continue;
    }
    if (own) joins = own;
    outcomes.push(outcome);
  }
  if (joins) await _fileBatchUndo(joins, [...joins.outcomes, ...outcomes]);
  else if (outcomes.length) await setDeleteUndo(outcomes);
  const s = nativePurgeStore.getState();
  if (_showsFolder(s, accountId, mailbox)) await reloadListInView();
  else s.updateSortedEmails?.();
}

/**
 * `delete-queue-changed {}`: re-read what the queue owes. A row it owes now
 * (another window's delete) hides; a row it owed and no longer does, without
 * landing it (the replay worker dropped it: the account is gone, a Graph or
 * vault-only folder), shows again. A tombstone the queue never listed is not
 * the queue's to lift (a submit not journalled yet, a Graph delete offline).
 */
let _relisting = null;
let _relistAgain = false;
export function onDeleteQueueChanged() {
  // One read at a time: a change that arrives during a read asks for one
  // more after it, so an older answer can never land after a newer one.
  if (_relisting) {
    _relistAgain = true;
    return _relisting;
  }
  _relisting = (async () => {
    try {
      do {
        _relistAgain = false;
        await _relistQueue();
      } while (_relistAgain);
    } finally {
      _relisting = null;
    }
  })();
  return _relisting;
}

async function _relistQueue() {
  let list;
  try {
    list = await api.deleteQueueList();
  } catch (error) {
    console.warn('[deleteQueue] Could not re-read the delete queue:', error);
    return;
  }
  const now = new Set(list.flatMap(entry => (entry.uids || []).map(uid => _targetId({ ...entry, uid }))));
  const left = new Set([..._owedIds].filter(id => !now.has(id) && !_held.has(id)));
  // A Graph delete is the app's own journal entry (_sendGraphDeletes), listed
  // with the queue's: one whose row its live send put back is not hidden again.
  const graphOwned = new Set(list.filter(entry => entry.arg?.graph)
    .flatMap(entry => (entry.uids || []).map(uid => _targetId({ ...entry, uid }))));
  const added = [...now].filter(id => !_owedIds.has(id) && !graphOwned.has(id));
  for (const id of left) {
    _owedIds.delete(id);
    _owedRows.delete(id);
  }
  for (const id of added) _owedIds.add(id);
  const before = nativePurgeStore.getState().deleteTombstones;
  const fresh = added.filter(id => !before.has(id));
  if (fresh.length) nativePurgeStore.setState({ deleteTombstones: new Set([...before, ...fresh]) });
  if (left.size && _withoutTombstones(left)) {
    await reloadListInView();
    return;
  }
  if (fresh.length) nativePurgeStore.getState().updateSortedEmails?.();
}

/**
 * `delete-queue-status {kept, refused, online}`, after every background pass
 * (every five minutes, mostly all 0): the daily reminder, only for what a pass
 * sent and the server refused, while the link is up. `kept` also holds the
 * delete the user just made, still in flight, which is no reminder's business.
 * Its 24 h guard is its own.
 */
export async function onDeleteQueueStatus(payload) {
  const { refused = 0, online = true } = payload || {};
  if (!refused || online === false) return false;
  const { remindOfUnfinished } = await import('./pendingActionsReminder');
  return remindOfUnfinished(refused);
}

// A batch delete that landed on the server: queue its sidecar prune, and stamp
// custody — a surviving vault copy is gold because WE removed the server copy,
// never because a uid set is missing it. See stores/slices/custody.js.
async function _noteLandedForBatch({ uid, accountId, mailbox, tombstone }, { prunes, surviving, isUnified, get }) {
  const groupKey = `${accountId}|${mailbox}`;
  if (!prunes.has(groupKey)) prunes.set(groupKey, { accountId, mailbox, uids: [] });
  prunes.get(groupKey).uids.push(uid);
  if (!isUnified && get().archivedEmailIds.has(vaultKey(accountId, mailbox, uid))) surviving.add(tombstone);
  await markServerDeleted(accountId, mailbox, uid);
}

// A delete nothing will finish (unqueued and failed, or refused for good): its
// row back, with its count and badge, and its tombstone lifted, so the
// reconcile re-derives it.
//
// `reopen` (one message): the open thread was pruned optimistically too, so
// the message goes back into it — only while that pruned thread is still what
// is open; a reader the user has since moved on from is not this delete's to
// reopen — and the folder reloads now.
//
// ponytail: the search result evicted at the optimistic paint is NOT put back
// — `pruneSearchResults` is one-way for the run, same as the move path.
// Re-running the query brings the hit back.
function _putBack(useMailStore, hidden, { accountId, mailbox, tombstone }, { reopen, isUnified }) {
  const get = () => useMailStore.getState();
  _reinsertRestored(useMailStore, hidden.removed.filter(r => _targetId(r) === tombstone));
  const ts = new Set(get().deleteTombstones);
  ts.delete(tombstone);
  useMailStore.setState({ deleteTombstones: ts });
  // A vault-only row was hidden by its tombstone alone (`localEmails` keeps it).
  get().updateSortedEmails();
  if (!reopen) return;
  const { threadUpdate } = hidden;
  const cur = get();
  if (threadUpdate && cur.selectedThread === threadUpdate.selectedThread && cur.selectedEmailId === threadUpdate.selectedEmailId) {
    useMailStore.setState({
      selectedThread: hidden.before.selectedThread,
      selectedEmailId: hidden.before.selectedEmailId,
    });
  }
  if (!isUnified
    && get().activeAccountId === accountId && get().activeMailbox === mailbox) get().loadEmails();
}

// The selection's reconcile: prune the header sidecar for every folder the
// batch touched, reload the list, and lift the tombstones of vault copies that
// survived.
//
// loadEmails() cannot prune for us: it derives `removedUids` by diffing the
// emails it had before against what the server returns, and the optimistic
// update already stripped these uids from `state.emails` — so they are absent
// from both sides and never register as newly-gone. Left unpruned, the session
// tombstone is the only thing hiding the row, and a reload (which wipes
// tombstones — they are store state) repaints a message that is gone from the
// server.
//
// Pin the identity: the uids were collected against the view that was active
// when the delete started (`state`), and the user can switch view while the
// server deletes run. Two halves, and BOTH matter:
//   - the KEY and the uids always come from `state`, never from live state.
//     Pruning the mailbox that happens to be on screen now, with uids from the
//     one we deleted from, makes a row disappear from a mailbox nobody touched.
//   - the prune still runs when the view HAS moved; only the count is dropped
//     (a null total leaves the stored one untouched). Skipping the prune
//     outright made a delete followed by an account switch never stick.
//
// Every folder the batch touched, in every view shape. All Inboxes and a
// branch listing skipped this once, and their rows came straight back from the
// header cache the next loadUnifiedInbox read — hidden only by a session
// tombstone, which an undo then lifted.
async function _reconcileBatch(useMailStore, state, { isUnified, prunes, surviving }) {
  const get = () => useMailStore.getState();
  const viewUnmoved = get().activeAccountId === state.activeAccountId && get().activeMailbox === state.activeMailbox;
  for (const g of prunes.values()) {
    // The count only for the single folder on screen: a spanning view's total
    // is its own, never one folder's.
    const ownFolder = !isUnified && viewUnmoved && g.accountId === state.activeAccountId && g.mailbox === state.activeMailbox;
    // Same reasoning for the in-memory uid set: these uids are gone from the
    // server and nothing downstream will take them out (see withoutUids).
    if (ownFolder) useMailStore.setState({ serverUids: withoutUids(get().serverUids, new Set(g.uids)) });
    // Rows are never written — the cache holds them already, and the list
    // would serialise the whole mailbox for a prune.
    await db.saveEmailHeaders(g.accountId, g.mailbox, [], ownFolder ? get().totalEmails : null, { removedUids: g.uids });
  }

  // No reload: the optimistic paint, the prune above and the uid set already
  // carry the delete, and a reload dropped every row paged in below the first
  // page. A delete that FAILED has its row put back (_reinsertRestored).
  if (isUnified) return;

  // Lift tombstones for messages whose local archive survived the server
  // delete. The uid set above no longer holds them, so the row cannot flash
  // back as "still on server".
  if (!surviving.size) return;
  const ts = new Set(get().deleteTombstones);
  for (const t of surviving) ts.delete(t);
  // The vault rows in memory were read before the delete, so they still say
  // "also on the server". The index on disk is already stamped; carry the same
  // fact into this paint rather than waiting for a cold read that only happens
  // when localEmails is empty.
  const survived = new Set([...surviving].map(t => Number(t.split('|')[2])));
  useMailStore.setState({
    deleteTombstones: ts,
    localEmails: get().localEmails.map(e => (survived.has(Number(e.uid)) ? { ...e, serverDeleted: true } : e)),
  });
  get().updateSortedEmails();
}


// ── deleteEmailFromServer workflow ──

// One message. Returns its undo record, or undefined where there is nothing to
// address: local-only, Graph, already gone, or still owed (the daemon's queue
// finishes it). `skipRefresh`: see deleteMessages.
export async function deleteEmailFromServer(uid, { skipRefresh = false, mailboxOverride = null, accountId = null } = {}) {
  const { outcomes } = await deleteMessages([{ key: uid, accountId, mailbox: mailboxOverride }], { ...ONE_DELETE, skipRefresh });
  return outcomes[0];
}

/**
 * One slot for a delete, however many messages it took.
 *
 * Restorable wins over permanent: a mixed batch offers the undo for what CAN
 * come back rather than reporting the half that cannot and leaving the rest
 * stranded. An empty list sets nothing — a local-only, Graph or offline delete
 * has nothing addressable, and leaves the previous slot alone. Resolves to
 * the slot it set, or null.
 *
 * Exported because the row menu deletes each copy of a thread row separately
 * (`skipRefresh`) and offers the whole row back in one go, and so does the
 * Notes to Self board for the copies of one note. `afterRestore` runs once the
 * messages are back, for a view the list reload does not repaint (the board);
 * one that fails is not a failed undo, the messages are back all the same.
 */
// The delete undo running now, whole (its restore and its bin recover): a
// Cmd+Z past the slot waits for it before it reads `_lastBinned`, or it sends
// `deleted.recover` for bin copies this run is about to recover itself.
let _deleteUndoRun = null;
function _runDeleteUndo(work) {
  const run = work();
  _deleteUndoRun = run;
  const done = () => { if (_deleteUndoRun === run) _deleteUndoRun = null; };
  run.then(done, done);
  return run;
}

export async function setDeleteUndo(outcomes, { afterRestore } = {}) {
  const repaint = async () => {
    try {
      await afterRestore?.();
    } catch (error) {
      console.warn('[undo] The messages are back; the view that asked could not repaint:', error);
    }
  };
  const { useMailStore } = await import('./boundStore');
  // The slot this call set, read as it is set (null when it set none).
  let filed = null;
  const setUndo = (entry) => {
    useMailStore.getState().setUndo(entry);
    filed = useMailStore.getState().undo;
  };
  // Addressable, not necessarily by uid. A server without UIDPLUS reports no
  // COPYUID, so `trashUid` is null for a message that is sitting in Trash and
  // is perfectly restorable — offering nothing there told the user their mail
  // was gone for good, under the word "permanently", and left it in the bin.
  // The Message-ID is the handle in that case: the daemon finds the copy by
  // it in Trash (`messages.restore`). Only a delete that resolved NO trash
  // folder is truly permanent.
  const restorable = (outcomes || []).filter(o => o?.trashUid != null || (o?.trash && o?.messageId));
  // What only the daemon's deleted-mail bin still holds: a permanent delete
  // it kept a copy of. Recovered from there, back to the folder it left.
  const binned = (outcomes || []).filter(o => o?.binId && !restorable.includes(o)).map(o => o.binId);
  _lastBinned = (outcomes || []).map(o => o?.binId).filter(Boolean);
  if (restorable.length) {
    setUndo({
      // "Moved to Trash" only when all of it went there.
      labelKey: binned.length ? 'undo.deletedKept' : 'undo.deleted',
      labelParams: { count: restorable.length + binned.length },
      run: () => _runDeleteUndo(async () => {
        await _restoreFromTrash(restorable);
        if (binned.length) await recoverFromBin(binned);
        await repaint();
      }),
    });
  } else if (binned.length) {
    setUndo({
      labelKey: 'undo.deletedKept',
      labelParams: { count: binned.length },
      run: () => _runDeleteUndo(async () => {
        await recoverFromBin(binned);
        await repaint();
      }),
    });
  } else if (outcomes?.length) {
    setUndo({
      labelKey: 'undo.deletedPermanently',
      labelParams: { count: outcomes.length },
      canUndo: false,
    });
  }
  return filed;
}

// Put the messages back where they were deleted from: one `messages.restore`
// for the whole undo. The daemon finds each Trash copy (the uid the delete
// recorded, else its Message-ID in Trash: never a guessed uid, which would
// move somebody else's message back), sends one MOVE per (account, Trash,
// folder), APPENDs the bin copy of what Trash no longer holds, re-keys the
// header cache and the vault copy, lifts the custody stamp and drops the bin
// copy (src-daemon/src/handlers/deleted.rs). The app keeps what is on screen.
//
// The rows go back on screen FIRST, before any round trip: the user pressed
// Undo, and a list that stays empty through a MOVE and a reload reads as an
// undo that did nothing. The reply re-keys them to the uids the server gave.
// What did not come back goes out again, and when nothing did, runUndo says
// "Undo failed" around what this throws.
async function _restoreFromTrash(outcomes) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  const back = _reinsertRestored(useMailStore, outcomes);
  _restoredUids.clear();
  let settle;
  _restoreInFlight = new Promise((resolve) => { settle = resolve; });

  // A row this undo could not put back (another view is on screen now), or a
  // message whose new uid the server did not name, is repainted by a reload.
  let reload = back.length < outcomes.length;
  let left = 0;
  const moved = new Set();
  // JMAP rows whose label came back under the uid they had: the ledger keeps
  // every uid it issued, so nothing was retired and nothing is re-keyed.
  const kept = new Set();
  try {
    let res;
    try {
      res = await api.restoreMessages(outcomes.map(o => ({
        accountId: o.accountId, mailbox: o.mailbox, uid: o.uid,
        trash: o.trash ?? null, trashUid: o.trashUid ?? null,
        messageId: o.messageId ?? null, binId: o.binId ?? null,
        // For the header cache when the bin holds no row of its own.
        row: o.row ?? null,
      })));
    } catch (error) {
      // No answer: the server may have some of it back. Out again, and the
      // reload shows what is true.
      reload = true;
      throw error;
    }
    const byId = new Map(outcomes.map(o => [_targetId(o), o]));
    const groups = new Map();
    for (const r of res?.restored || []) {
      const id = _targetId(r);
      const o = byId.get(id);
      if (!o) continue;
      moved.add(id);
      if (r.newUid == null) { reload = true; continue; }
      if (r.newUid === o.uid) { kept.add(id); continue; }
      const k = `${o.accountId}|${o.mailbox}`;
      if (!groups.has(k)) groups.set(k, { accountId: o.accountId, mailbox: o.mailbox, outcomes: [], pairs: [] });
      groups.get(k).outcomes.push(o);
      groups.get(k).pairs.push([o.uid, r.newUid]);
    }
    // The delete stamped the in-memory vault rows too; a copy back under the
    // same uid must stop saying it is gone (re-keyed rows get the same
    // treatment in _rekeyRestored).
    if (kept.size) {
      const now = get();
      useMailStore.setState({
        localEmails: now.localEmails.map((e) => (kept.has(_rowId(e, now)) ? { ...e, serverDeleted: false } : e)),
      });
    }
    for (const g of groups.values()) _rekeyRestored(useMailStore, g, g.pairs);
    // What did not come back stays where it is: off the list again.
    const failed = back.filter(r => !moved.has(_targetId(r)));
    if (failed.length) _hideDeleted(useMailStore, failed);
    if (!moved.size && res?.failed?.length) {
      // Bare: runUndo already says "Undo failed: {{err}}" around whatever
      // this throws, and saying it twice reads as a bug. The daemon answers
      // a catalog key.
      throw new Error(String(res.failed[0]?.error || 'deletedBin.recoverFailed'));
    }
    left = res?.failed?.length || 0;
  } catch (error) {
    // Only what did not move comes back out; what did is on the server again.
    const failed = back.filter(r => !moved.has(_targetId(r)));
    if (failed.length) _hideDeleted(useMailStore, failed);
    throw error;
  } finally {
    try {
      if (reload) await reloadListInView();
    } finally {
      // A retired uid stays tombstoned: the message it named has a new one,
      // and anything still holding the old number (a header cache a sync
      // wrote back, a vault row filed under it) must not paint it. After the
      // reload, which is what replaces a row whose new uid nobody named.
      useMailStore.setState({
        deleteTombstones: new Set([...get().deleteTombstones, ...outcomes.map(_targetId).filter(id => !kept.has(id))]),
      });
      get().updateSortedEmails();
      settle();
      _restoreInFlight = null;
      // Back on the server: the daemon dropped its bin copy, and Cmd+Z must
      // not offer it again.
      _forgetBinned(outcomes.filter(o => moved.has(_targetId(o))).map(o => o.binId).filter(Boolean));
    }
  }
  await _reportNotPutBack(left);
}

// Some of the messages came back and some did not: one warning says how many.
// After the reload, which clears the banner.
async function _reportNotPutBack(count) {
  if (!count) return;
  const { useMailStore } = await import('./boundStore');
  const message = tr('undo.notPutBack', { count });
  useMailStore.setState({ error: message, errorType: 'warning', errorTypeFor: message });
}

// ── The deleted-mail bin (daemon `deleted.*`) ──
//
// Every delete leaves a whole copy in the daemon's bin beside app.db. The
// undo slot reaches it for a delete the server cannot take back, and Cmd+Z
// reaches the last delete's copies after the slot is gone (replaced by a
// later action, or already spent on something else).

// The bin copies of the last delete. Only the last, like the undo slot.
let _lastBinned = [];

// Bin copies that are spent: the daemon dropped them with the restore.
function _forgetBinned(ids) {
  if (!ids.length) return;
  _lastBinned = _lastBinned.filter(id => !ids.includes(id));
}

/**
 * Put bin copies back: on the server (moved back out of Trash when it still
 * holds them, else uploaded to the folder they left), or `local` into the
 * vault. The list reloads rather than repainting rows optimistically: the
 * message comes back under a uid only the reload learns, so nothing here
 * addresses a row `keyAfterUndo` would have to wait for.
 */
export async function recoverFromBin(ids, target = 'server') {
  _lastBinned = _lastBinned.filter(id => !ids.includes(id));
  const res = await daemonCall('deleted.recover', { ids, target });
  if (res?.recovered?.length) {
    const { useMailStore } = await import('./boundStore');
    // A recover that answers the uid the delete tombstoned (a local one, or a
    // JMAP label put back under its ledger uid) shows that row again. An IMAP
    // server recover answers the new uid, so this deletes nothing there and
    // the retired uid stays hidden.
    const ts = new Set(useMailStore.getState().deleteTombstones);
    for (const r of res.recovered) ts.delete(_targetId(r));
    useMailStore.setState({ deleteTombstones: ts });
    if (useMailStore.getState().accounts?.length) await reloadListInView();
  }
  if (res?.failed?.length && !res?.recovered?.length) {
    const key = res.failed[0]?.error;
    throw new Error(tr(typeof key === 'string' && key.startsWith('deletedBin.') ? key : 'deletedBin.recoverFailed'));
  }
  await _reportNotPutBack(res?.failed?.length);
  return res;
}

/**
 * Put back on server: vault copies whose server copy is gone go back to the
 * folder they are filed in (`items`: `{ accountId, mailbox, uid }`). The
 * daemon appends them through the deleted bin's recover path, re-files each
 * vault copy under the uid the server gave it and lifts its only-copy stamp
 * (`messages.put_back`). The app follows the new uids and reloads, so the
 * custody it shows is what the daemon wrote; nothing is repainted ahead.
 */
export async function putBackOnServer(items) {
  const res = await daemonCall('messages.put_back', { items });
  const restored = res?.restored || [];
  if (restored.length) {
    const { useMailStore } = await import('./boundStore');
    const groups = new Map();
    for (const r of restored) {
      if (r.newUid == null || r.newUid === r.uid) continue;
      const key = `${r.accountId}\u0000${r.mailbox}`;
      if (!groups.has(key)) groups.set(key, { place: { accountId: r.accountId, mailbox: r.mailbox }, pairs: [] });
      groups.get(key).pairs.push([r.uid, r.newUid]);
    }
    for (const { place, pairs } of groups.values()) _rekeyRestored(useMailStore, place, pairs);
    if (useMailStore.getState().accounts?.length) await reloadListInView();
  }
  if (res?.failed?.length && !restored.length) {
    const key = res.failed[0]?.error;
    const known = typeof key === 'string' && (key.startsWith('putBack.') || key.startsWith('deletedBin.') || key.startsWith('errors.'));
    throw new Error(tr(known ? key : 'putBack.failed'));
  }
  await _reportNotPutBack(res?.failed?.length);
  return res;
}

/**
 * Cmd+Z: the undo slot while it holds something to undo; past it, the last
 * delete's bin copies, back on the server. False when there was nothing.
 */
export async function undoLastAction() {
  const { useMailStore } = await import('./boundStore');
  const state = useMailStore.getState();
  if (state.undo?.canUndo) return state.runUndo();
  // A delete undo still running (the slot's own run, spent the moment it
  // started) owns its bin copies: its restore's, and the permanent deletes'
  // its own recover is about to send. Recovered alongside it, the bin's
  // APPEND puts a second copy back, or its recover fails over mail that did
  // come back. Wait for the whole run, then take only what it left.
  if (_restoreInFlight) await _restoreInFlight;
  if (_deleteUndoRun) await _deleteUndoRun.catch(() => {});
  if (!_lastBinned.length) return false;
  try {
    await recoverFromBin(_lastBinned);
    return true;
  } catch (e) {
    useMailStore.setState({ error: tr('undo.failed', { err: tErr(e) }) });
    return false;
  }
}

// Point the rows an undo put back at the uids the server gave them, on screen
// and in this window's vault sets. The daemon already re-keyed the header
// cache, re-filed the vault copy and lifted its custody stamp
// (`messages.restore`); what is left is the app's own memory of them.
function _rekeyRestored(useMailStore, { accountId, mailbox }, pairs) {
  const get = () => useMailStore.getState();
  const newOf = new Map(pairs.map(([old, uid]) => [_targetId({ accountId, mailbox, uid: old }), uid]));
  for (const [id, uid] of newOf) _restoredUids.set(id, uid);
  const live = get();
  const moveRow = (e) => {
    const uid = e && newOf.get(_rowId(e, live));
    if (uid == null) return e;
    // COPYUID gives a new location, not native original-row identity proof.
    const { _nativeIdentity, _nativeExpectedIdentity, ...unbound } = e;
    return { ...unbound, uid };
  };
  const rekey = (k) => _restoredKey(k, newOf, live.activeAccountId, live.activeMailbox);
  useMailStore.setState({
    emails: live.emails.map(moveRow),
    sentEmails: live.sentEmails.map(moveRow),
    selectedEmailIds: new Set([...live.selectedEmailIds].map(rekey)),
    selectedEmailSnapshots: new Map([...live.selectedEmailIds].map(key => [rekey(key), rekey(key) === key ? live.selectedEmailSnapshots?.get(key) ?? null : null])),
    ...(live.selectedEmailId != null
      ? { selectedEmailId: rekey(live.selectedEmailId), selectedEmail: moveRow(live.selectedEmail) }
      : {}),
  });
  // A new uid moves no row in or out, so like a flag change it is invisible to
  // the list's fingerprints: the thread rows kept the old row, which the
  // retired uid's tombstone then hid.
  _refreshAfterFlagChange(useMailStore);

  // The header memo is stamped by counts (total, cached, modseq) and a re-key
  // keeps every one of them: the memo taken when this mailbox was left still
  // matches the cache and would paint the retired uid, which its tombstone then
  // hides. Nothing but the app's own write can swap a uid inside a count.
  forgetHeaderMemo(accountId, mailbox);

  // The vault copy is filed under the new uid now (the daemon re-filed it):
  // this window's sets and rows follow, or it renders next to the message it
  // is a copy of, still claiming to be on the server's old uid. A set that
  // never held the old uid is left as it was.
  const swap = (set, keyOf = (uid) => uid) => {
    if (!set) return set;
    const out = new Set(set);
    for (const [old, uid] of pairs) if (out.delete(keyOf(old))) out.add(keyOf(uid));
    return out;
  };
  // The group cache holds bare uids, the store's sets are keyed by folder.
  const swapKeyed = (set) => swap(set, (uid) => vaultKey(accountId, mailbox, uid));
  const group = getArchivedGroup(accountId, mailbox);
  if (group) setArchivedGroup(accountId, mailbox, swap(group));
  const now = get();
  useMailStore.setState({
    archivedEmailIds: swapKeyed(now.archivedEmailIds),
    savedEmailIds: swapKeyed(now.savedEmailIds),
    localEmails: now.localEmails.map((e) => {
      const uid = newOf.get(_rowId(e, now));
      if (uid == null) return e;
      const { _nativeIdentity, _nativeExpectedIdentity, ...unbound } = e;
      return { ...unbound, uid, serverDeleted: false };
    }),
  });
  _refreshAfterFlagChange(useMailStore);
}


// Write custody fields onto the vault's index entry for one message.
//
// `local_index_append` upserts by uid, so re-appending the existing entry with
// the extra fields is the whole write — no Rust change, and the entry keeps its
// own `source` ('local' / 'local_sent' / 'local_draft'), which custody reads
// separately as `_origin`.
//
// Every gold claim goes through here, because every gold claim has to survive a
// reload: an in-memory stamp dies with the session and the row goes quiet again
// on the next launch, which is the same silence the bug produced.
//
// @returns {Promise<boolean>} whether the stamp reached disk.
export async function stampVaultEntry(accountId, mailbox, uid, extra) {
  if (!accountId || !mailbox || uid == null) return false;
  try {
    const entry = await db.getLocalIndexEntry(accountId, mailbox, uid);
    if (entry) {
      await api.appendLocalIndex(accountId, mailbox, [{ ...entry, ...extra }]);
      return true;
    }
    // No entry yet. The bulk archive path stores the .eml through Rust and
    // never writes one, so without this a bulk-archived message loses its gold
    // the moment the app restarts.
    //
    // Only for a message the vault actually holds: writing an entry for one it
    // does not would put a row on screen with nothing behind it.
    const { useMailStore } = await import('./boundStore');
    const state = useMailStore.getState();
    if (!state.archivedEmailIds?.has(vaultKey(accountId, mailbox, uid))) return false;
    // The row of THIS message: found by where it lives, never by its bare uid.
    // A row with no folder used to match any folder, and so any account's, and
    // its header was written into this message's entry.
    const target = { accountId, mailbox, uid };
    const row = [...(state.localEmails || []), ...(state.emails || []), ...(state.sortedEmails || [])]
      .find(e => sameMessage(e, target, state));
    if (!row?.subject) return false;
    await api.appendLocalIndex(accountId, mailbox, [indexEntryFor(row, extra)]);
    return true;
  } catch (e) {
    console.warn('[stampVaultEntry] Failed to stamp uid', uid, extra, e);
    return false;
  }
}

// "This app deleted the server copy" — one of the three proofs custody accepts.
export async function markServerDeleted(accountId, mailbox, uid) {
  // Every server delete the app confirmed lands here (the bulk selection, a
  // replayed journal entry, cleanup rules): a reminder on that copy ends.
  void dismissFollowUpsAt([{ accountId, mailbox, uid }]).catch(() => {});
  return stampVaultEntry(accountId, mailbox, uid, { serverDeleted: true });
}

// ── pruneSearchResults ──
//
// A search result list is not `emails`: the optimistic row removal, the
// tombstones and the post-delete reconcile all act on the folder's list, and
// `loadEmails` reloads a folder, never a search. So a message deleted out of
// an open result list stayed on screen — with its row still clickable — until
// the query was run again. `removeSearchResults` is the store's own eviction;
// the callers just have to name the copies.
//
// Awaited at the optimistic paint, not after the round trip: "gone from the
// list now" is the same promise the row removal makes, and the eviction is
// permanent for the run either way (the move path made that trade first).
//
// The key is `emailKey`'s, never a selection key — a single folder's list keys
// its selection by bare uid, which matches no result row at all.
// And the badge beside each saved view: a read, a star, a delete or a move
// can change what a view holds. The store asks the daemon once, a beat after
// the last of a burst, so every path below can say so without waiting on it.
let _viewStoreLoad = null;
const _viewStore = () => (_viewStoreLoad ??= import('../../stores/viewStore'));
function viewCountsStale() {
  _viewStore()
    .then(({ scheduleViewCountsRefresh }) => scheduleViewCountsRefresh())
    .catch(error => console.warn('[messageMutations] Could not count the saved views again:', error));
}

const _resultKey = ({ accountId, mailbox, uid }) => emailKey({ _accountId: accountId, _mailbox: mailbox, uid });

const _messageOf = copy => {
  const id = copy.messageId && normalizeMessageId(copy.messageId);
  return id ? `${copy.accountId}|${id}` : _resultKey(copy);
};

// `copies`: `{ accountId, mailbox, uid, messageId? }`.
export async function pruneSearchResults(copies) {
  if (!copies.length) return;
  const { useSearchStore } = await import('../../stores/searchStore');
  const search = useSearchStore.getState();
  if (!search.searchActive) return;
  const listed = search.searchResults?.length ?? 0;
  search.removeSearchResults(copies.map(_resultKey));
  const left = listed - (useSearchStore.getState().searchResults?.length ?? 0);
  // The open view's total goes with them. Not waited for: a delete's journal is next.
  void _viewStore().then(({ useViewStore }) => {
    const { moreCursor, messagesLeft } = useViewStore.getState();
    // A view not listed to its end loses unlisted messages too (select all). It counts
    // messages: the copies of one, by its Message-ID where the caller gave it, are one.
    messagesLeft?.(moreCursor ? new Set(copies.map(_messageOf)).size : left);
  }).catch(() => {});
}

// ── selectionStillNames ──
//
// Does the reader STILL hold the message this mutation is about?
//
// Every selection clear below is decided from a snapshot taken before a round
// trip that takes seconds. The snapshot says "this delete owned the reader",
// which was true when the user clicked — and by the time the server answers
// they have opened something else, which the clear then closes under them. The
// caller's flag stays the intent; this is the fact. Same re-read
// markEmailReadStatus does before it closes the viewer.
//
// `selectedEmailId` is the field to ask: selectEmail sets it on the click and
// leaves `selectedEmail` null until the body lands, so a selection made inside
// the window is invisible to anything that reads the object.
//
// Two shapes, because the callers have two: a single message (uid + where it
// lives) and a batch (the selection keys it resolved).
export function selectionStillNames(get, { uid, accountId, mailbox, keys } = {}) {
  const id = get().selectedEmailId;
  if (id == null) return false;
  if (keys) return keys.has(id);
  // A single folder's list keys by bare uid; a spanning one (and a merged Sent
  // copy anywhere) by the full key, which has to agree on the folder too.
  if (id === uid) {
    // A bare UID is meaningful only in the view that supplied it. Once the
    // user changes account/folder, the same number may name another message.
    return get().activeAccountId === accountId && get().activeMailbox === mailbox;
  }
  const k = _parseSelKey(id);
  return k.uid === uid && k.accountId === accountId && k.mailbox === mailbox;
}

// ── applyServerRemoval ──
//
// "The server does not hold this uid." Two callers with the same fact from
// different directions: the delete above, which just made it true, and
// selectEmail, which finds it out when a body fetch proves the message gone —
// a message deleted from another client leaves a row behind that errors on
// every click, and the row outlives the session because the header sidecar
// still has it.
//
// NOT a delete: nothing leaves the vault. An archived copy simply stops being
// shadowed by the server row and re-derives as `local-only` — "deleted from
// server" is a state this list already renders. Dropping the uid from a
// COMPLETE enumeration is what enables it (see withoutUids), and
// `removedUids` is what stops the sidecar re-hydrating the row on reload.
export async function applyServerRemoval(uid, {
  accountId, mailbox, isUnified = false, skipRefresh = false, clearSelection = true,
  deletedByUs = false, counted = false,
} = {}) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  // The server copy is gone now, not just hidden (_hideDeleted counted then).
  viewCountsStale();
  // A follow-up reminder pinned on this Sent copy now points at nothing: a
  // delete from the reader it opened, or an open that found it gone.
  void dismissFollowUpsAt([{ accountId, mailbox, uid }]).catch(() => {});

  // Record the removal on the vault entry before touching the store: this is
  // the only durable proof that the server copy is gone by our own hand, and
  // it is what makes the row gold. Derivation used to infer it from "uid not
  // in the active mailbox's set", which is a mailbox fact wearing a server
  // fact's clothes — see stores/slices/custody.js. Best-effort: a message with
  // no vault copy has no entry to stamp, and its row leaves the list anyway.
  //
  // ONLY for a delete this app issued. The other caller (selectEmail, on a
  // fetch that proves the uid is not in the mailbox) knows one mailbox lost
  // the message and nothing more — the message may well be sitting in All Mail
  // or the Bin, and that is precisely the guess this whole change removes.
  if (deletedByUs) await markServerDeleted(accountId, mailbox, uid);

  // `localEmails` can still contain the optimistic row after a local-only
  // delete has removed its Maildir file. Ask the durable archive index instead
  // and fail closed when it cannot prove that the vault copy survived.
  let archivedLocally = false;
  if (deletedByUs) {
    try {
      const archivedIds = (await db.getVaultUidSets(accountId, mailbox))?.archived;
      // I-5: `null` means "could not read" — the exact case this fail-closed
      // guard exists for. Route it through the same catch as a thrown error
      // instead of letting `.has` on `null` throw by accident.
      if (archivedIds == null) throw new Error('could not read the archive index');
      archivedLocally = archivedIds.has(uid) || archivedIds.has(Number(uid));
    } catch (error) {
      // A failed durability read cannot prove that the vault survived. Keep
      // the tombstone in place and let a later reconcile decide.
      console.warn('[deleteEmail] Could not verify surviving vault copy:', error);
    }
  }
  // Every read above yielded to the user. Re-check the live view now: the
  // original delete may have started in Unified, then landed after the user
  // switched to another account's folder. A UID is only safe to filter from a
  // single-folder view when that folder is the target; a spanning view can
  // filter by the row's stamped account and mailbox.
  const live = get();
  const liveSpansMailboxes = live.activeMailbox === 'UNIFIED' || !!live.mailboxScope;
  const targetViewMatches = live.activeAccountId === accountId && live.activeMailbox === mailbox;
  const viewMatches = liveSpansMailboxes || targetViewMatches;
  // A uid names a message only inside one (account, mailbox): another
  // account's row, or this account's merged Sent copy, carries the same number
  // in a list that holds both. Every row is read at its own location, and the
  // view is never a wildcard (sameMessage, unifiedHelpers).
  const isRow = (e) => sameMessage(e, { accountId, mailbox, uid }, live);
  const isRemoved = viewMatches ? isRow : () => false;
  const currentEmails = live.emails;
  const currentSentEmails = live.sentEmails;
  const targetIsInSpanningView = liveSpansMailboxes
    && [...currentEmails, ...currentSentEmails].some(isRow);
  // `counted`: a delete's optimistic paint (_hideDeleted) already took it off.
  // A view that spans mailboxes counts only what it lists, so it drops one
  // only when a row in it was the message. A branch listing's activeMailbox
  // is its root, a real folder, so "the view is the target" is no proof there:
  // the root's uid may name no row in the branch at all. A single folder's
  // list is paged, so a row that is not loaded is still in its count.
  const totalIncludesTarget = !counted
    && (liveSpansMailboxes ? targetIsInSpanningView : targetViewMatches);
  const filteredEmails = currentEmails.filter(e => !isRemoved(e));
  const filteredSent = currentSentEmails.filter(e => !isRemoved(e));
  const newTotal = totalIncludesTarget
    ? Math.max(0, (live.totalEmails || 0) - 1)
    : live.totalEmails;
  const updates = {
    emails: filteredEmails,
    sentEmails: filteredSent,
    totalEmails: newTotal,
  };
  if (clearSelection && selectionStillNames(get, { uid, accountId, mailbox })) {
    updates.selectedEmailId = null;
    updates.selectedEmail = null;
    updates.selectedEmailSource = null;
    updates.selectedThread = null;
  }
  // The server confirmed this uid is gone, so take it out of the uid set too.
  // Only the active view's set — uids are per-mailbox, and the store holds one
  // mailbox's set at a time. See withoutUids for why loadEmails() below cannot
  // do this for us.
  if (!isUnified && accountId === get().activeAccountId && mailbox === get().activeMailbox) {
    updates.serverUids = withoutUids(get().serverUids, new Set([uid]));
  }
  // The vault rows already in memory carry custody with them (db.getArchivedEmails
  // stamps it at read time), so stamp them here too rather than waiting for the
  // next disk read — the row must go gold in this paint, not the one after.
  if (deletedByUs && viewMatches) updates.localEmails = get().localEmails.map(e => (
    isRow(e) ? { ...e, serverDeleted: true } : e
  ));

  // The optimistic delete installed a session tombstone so a stale header
  // cache could not repaint the row while the server request was in flight.
  // Once this app has confirmed the delete, an archived copy must be allowed
  // to re-derive as local-only. Lift only the exact account/mailbox/UID key;
  // bare UIDs are shared by folders and accounts in unified views.
  if (deletedByUs && archivedLocally) {
    const tombstones = new Set(get().deleteTombstones);
    tombstones.delete(`${accountId}|${mailbox}|${uid}`);
    updates.deleteTombstones = tombstones;
  }

  useMailStore.setState(updates);
  // Not counted by a delete's paint: the badge loses this message now. An INBOX
  // list that is the whole inbox recounts right after and wins.
  if (!counted) _shiftUnread(currentEmails.filter(isRemoved).map(row => ({ accountId, mailbox, row })), -1);
  get().updateSortedEmails();

  const exactTargetFolder = !liveSpansMailboxes && targetViewMatches;
  // Prune by UID and never write rows: the cache already holds every other
  // row, and re-sending the store's list serialised the whole mailbox (tens of
  // MB for a big folder) for one removal. When the user changed folders while
  // this delete was on the wire, the count is left alone too — the one in
  // memory belongs to another mailbox.
  //
  // A spanning view takes exactly that shape — `[]` and a null total, so the
  // write is the prune and nothing else. Skipping it there is what made the
  // unified list the one place a vanished row outlived the session: the
  // filtered row came straight back from the header cache on the next
  // loadUnifiedInbox (it reads each account's cache, never a live listing),
  // and every click on it failed again until the daemon's own reconcile came
  // round, up to six hours later.
  // Not for a vault-only folder: no server lists it, so it has no header
  // cache, and a write here would create one.
  if (!isLocalMailbox(live.localFolders, accountId, mailbox)) {
    await db.saveEmailHeaders(
      accountId, mailbox, [],
      exactTargetFolder ? newTotal : null,
      { removedUids: [uid] },
    );
  }

  // No reload here. The row, the count, the uid set and the header cache all
  // took the removal above; a reload re-listed the newest page and dropped
  // every row paged in below it (a long Graph list went back to one page on
  // each delete). A delete that FAILED has its row put back (_reinsertRestored).
}


// ── flag helpers (shared by read state, the star, \Answered and $Forwarded) ──

// Add or remove one flag, deduped. Read state is just this with '\\Seen'.
export const withFlag = (flags, flag, on) => on
  ? [...(flags || []), flag].filter((f, i, a) => a.indexOf(f) === i)
  : (flags || []).filter(f => f !== flag);

const _withSeen = (flags, read) => withFlag(flags, '\\Seen', read);

// A row with its flags mapped — the row itself when they come out the same, so
// a container that holds nothing changed keeps its identity (updateSortedEmails
// memoises on the lists).
function _flagRow(row, map) {
  const flags = map(row.flags);
  const was = row.flags || [];
  return flags.length === was.length && flags.every(f => was.includes(f)) ? row : { ...row, flags };
}

// One message's flag change on the server. Graph accounts have no IMAP flags —
// the bulk path used to skip this branch, so mark-as-read silently failed there
// — and only two of ours map onto anything Graph understands: isRead and its
// own flag, which is our star. \Answered and keywords have no equivalent, so
// they are dropped with a line rather than sent as something else.
export async function _setFlagOnServer(account, accountId, mailbox, uid, flags, action, row = null) {
  // The phone engine sends a flag for every kind of account itself.
  if (!import.meta.env.ARIA_PHONE && isGraphAccount(account)) {
    // The row's own `_graphId` first (cacheManager's ladder), then the map.
    const graphId = await resolveGraphMessageId(accountId, mailbox, uid, { row, account });
    if (!graphId) {
      // Nothing was sent: thrown, so the change stays owed (replayOps gives up
      // on it after a day, by `noGraphId`).
      throw Object.assign(new Error(tr('errors.noGraphIdForUid', { uid })), { noGraphId: true });
    }
    const on = action === 'add';
    if (flags.includes('\\Seen')) await api.graphSetRead(account, graphId, on);
    if (flags.includes('\\Flagged')) await api.graphSetFlagged(account, graphId, on);
    const rest = flags.filter(f => f !== '\\Seen' && f !== '\\Flagged');
    if (rest.length) console.log('[setFlagOnServer] Graph has no equivalent for', rest);
    return;
  }
  await api.updateEmailFlags(account, uid, flags, action, mailbox);
}

export const _setSeenOnServer = (account, accountId, mailbox, uid, read) =>
  _setFlagOnServer(account, accountId, mailbox, uid, ['\\Seen'], read ? 'add' : 'remove');

// Re-derive everything the list renders from after a flag-only change.
// A flag change moves no message in or out of the list, so it is invisible to
// the fingerprints in updateSortedEmails/getChatEmails/getThreads unless the
// flag counter is bumped first, and EmailList only rebuilds its threads when
// _flagSeq changes. Skip any of the three and the rows keep the old flags.
function _refreshAfterFlagChange(useMailStore) {
  bumpFlagChangeCounter();
  useMailStore.setState(state => ({ _flagSeq: state._flagSeq + 1 }));
  useMailStore.getState().updateSortedEmails();
  viewCountsStale();
}

// Is `e` the row of this message? Its own location against the target's, with
// no wildcard (sameMessage): a delayed mark lands after the user may have
// switched accounts, and a bare row of the new view under the same folder name
// and uid is another message.
const _rowOf = (s, accountId, mailbox, uid) => (e) => sameMessage(e, { accountId, mailbox, uid }, s);

// The durable half of a flag change.
//
// One Rust call lands it on every copy the vault keeps: the Maildir file name
// (which restore and the external mirror read the flags off), the mirror's
// copy, the custody entry (which the unified list reads a vault row back from)
// and the header sidecar (which the next repaint from cache reads). Each of
// those used to be written by a different path or by none — a message marked
// read here restored to a new server as unread, a vault row rebuilt from its
// file rendered unread whatever had been done to it, and a switch away and
// back repainted the old state until the next delta sync corrected it.
//
// Best-effort, and silent for a message the vault does not hold: Rust finds
// nothing to rename or patch and says so in its counts.
//
// The one flag goes as a delta (`on`), never as the row's whole list: a row
// can be behind the vault copy (the Notes to Self reader marks the copy it
// opened, not an INBOX row of the same message), and its list would take that
// change back off the file and the cached header.
//
// One call for all of `uids`: the writer rewrites the whole index file, so a
// call per message would race itself and the losers' flags would vanish.
//
// A uid is a name only inside one (account, mailbox), and the row is the proof
// of which one: a Sent copy merged into the INBOX list carries
// `_fromSentFolder` / `_mailbox`, and INBOX's own message under that number
// is a different file — the one restore uploads. So a uid with no row of THIS
// folder is skipped rather than guessed at.
//
// A saved view's or a search's row lives only in `searchResults`; the pool
// (resolvePool) holds it, when it names its account and folder.
//
// `namedUids` need no row: their caller named the folder from the vault
// itself (the Notes to Self board, whose copies the daemon lists from the
// vault's own files), which is the proof a row otherwise gives. A board card
// is no row, so without this its star, and the undo of it, never reached the
// vault file the board reads its stars back from.
async function _persistVaultFlags(useMailStore, accountId, mailbox, uids, flag, on, namedUids = []) {
  try {
    const s = useMailStore.getState();
    const pool = resolvePool(s);
    const changes = [];
    for (const uid of uids) {
      if (!namedUids.includes(uid)) {
        const isRow = _rowOf(s, accountId, mailbox, uid);
        if (!pool.some(isRow)) {
          console.warn('[persistVaultFlags] No row of %s/%s for uid %s — vault copy left as it was', accountId, mailbox, uid);
          continue;
        }
      }
      changes.push({ uid, flags: [flag], on });
    }
    if (!changes.length) return;
    const accountEmail = s.accounts?.find(a => a.id === accountId)?.email || null;
    // Chained per folder, reserved now: a change and its undo write the same
    // vault files, and the undo's must not land first.
    await _chainOn(vaultTails, [`${accountId}|${mailbox}`], () => api.vaultApplyFlags(accountId, mailbox, accountEmail, changes));
    // The index the views count from is patched with the vault copy, and the
    // count asked for at the repaint may have run before this landed.
    viewCountsStale();
  } catch (e) {
    console.warn('[persistVaultFlags] Failed to persist flags for', accountId, mailbox, uids, e);
  }
}

const _persistVaultSeen = (useMailStore, accountId, mailbox, uids, read) =>
  _persistVaultFlags(useMailStore, accountId, mailbox, uids, '\\Seen', read);

// Land one message's \Seen change on every surface that renders read state:
// the list row, the open viewer copy, the cached body, the derived lists and
// the sidebar badge. The body cache is the easy one to miss — it freezes the
// flags the message had when it was fetched, so skipping it makes the next
// open of that message show the stale state and offer the wrong next action.
export function applySeenLocally(useMailStore, { accountId, mailbox, uid, read, isUnified = false }) {
  // The row of THIS folder: a Sent copy merged into the INBOX list and INBOX's
  // own message share a uid, and only one of them changed. A row that names
  // no folder is the view's — which is where `mailbox` came from.
  const s = useMailStore.getState();
  const isRow = _rowOf(s, accountId, mailbox, uid);
  const matches = (e) => isRow(e) && (!isUnified || e._accountId === accountId);
  // The key names the account, so a row of another one is not matched.
  patchEverywhere([`${accountId}-${mailbox}-${uid}`], (row) => _flagRow(row, (f) => _withSeen(f, read)), { skipDerived: true });

  // With the unread filter on, this row has just stopped matching it. Hold it
  // on screen for the rest of the filter session — auto-mark-on-open is the
  // main caller, and a message that vanishes a beat after you open it reads as
  // the list losing mail. Keyed the way the list keys its rows, off the row
  // itself: a hand-built key is the wrong shape half the time (a bare uid in
  // one folder's list, `account:mailbox:uid` in a spanning one).
  if (read) {
    const after = useMailStore.getState();
    const row = [...after.emails, ...(after.localEmails || []), ...(after.sentEmails || [])].find(matches)
      || (after.selectedEmail && matches(after.selectedEmail) ? after.selectedEmail : null);
    if (row) after.keepVisibleWhileUnreadFiltered([selectionKey(row, after)]);
  }

  // The badge moves by one, from the state the row had (unreadCounts); a list
  // that is the whole INBOX recounts over it in the refresh below.
  const prior = resolvePool(s).find(matches);
  if (prior && !!prior.flags?.includes('\\Seen') !== read) void shiftInbox([{ accountId, mailbox, row: prior }], read ? -1 : 1, 'changedReadState');
  _refreshAfterFlagChange(useMailStore);
  _persistVaultSeen(useMailStore, accountId, mailbox, [uid], read);
}


// ── markEmailReadStatus workflow ──

export async function markEmailReadStatus(uid, read) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const state = get();
  // The message this uid names — account and folder from the row, not from
  // the view: the INBOX list merges the account's Sent copies in, and INBOX
  // has its own message under a merged copy's number. The viewer's toggle is
  // the caller, so the open copy (stamped with its folder when it was opened)
  // is the answer whenever it matches. Otherwise a bare uid names a message
  // only inside the folder on screen (sameMessage: a merged Sent copy sharing
  // the number is another message), and in a view spanning folders it names
  // none, so nothing is written for it.
  const open = state.selectedEmail?.uid === uid ? state.selectedEmail : null;
  if (!open && spansMailboxes(state)) return;
  const inView = { accountId: state.activeAccountId, mailbox: state.activeMailbox, uid };
  const row = open || resolvePool(state).find(e => sameMessage(e, inView, state));
  const loc = resolveEmailLocation(row, state);
  const accountId = loc?.accountId || state.activeAccountId;
  const rawMailbox = loc?.mailbox || state.activeMailbox;
  const mailbox = rawMailbox === 'UNIFIED' ? 'INBOX' : rawMailbox;
  const account = state.accounts.find(a => a.id === accountId);
  if (!account) return;

  try {
    // The one flag core: rows, vault, journal, server — in that order, so a
    // reload between the journal write and the round-trip finishes the change
    // rather than losing it.
    // `emailObj` so the vault-only guard in there can see what kind of row
    // this is — the viewer's toggle reaches a vault-only message too.
    await applyFlagToTargets([{ account, accountId, mailbox, uid, emailObj: row }], '\\Seen', read);

    // The reader stays put. Marking the open message unread used to close it —
    // "not dealt with yet" — but a flag change is not one of the three things
    // allowed to take a message off the screen (a delete, a move, or the
    // close button). Nothing reopens it either: the auto mark-as-read runs on
    // open, not on a flag write, so the message stays open and unread.
  } catch (error) {
    useMailStore.setState({ error: tr('svc.messageMutations.couldChangeReadStatusServer', { error: tErr(error) }) });
  }
}


// ── exportEmail workflow ──

export async function exportEmail(uid, subject) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  const state = get();
  const isUnified = spansMailboxes(state);
  const unified = isUnified ? _resolveUnifiedContext(uid, state) : null;
  const accountId = unified?.accountId || state.activeAccountId;
  const mailbox = (unified?.mailbox || state.activeMailbox) === 'UNIFIED' ? 'INBOX' : (unified?.mailbox || state.activeMailbox);
  const localId = `${accountId}-${mailbox}-${uid}`;
  return db.exportEmail(localId, subject);
}


// ── the one flag workflow (read state, the star, \Answered, $Forwarded) ──

// Graph has no batch flag write: each message is its own request, this many
// at a time.
const GRAPH_FLAG_CONCURRENCY = 4;

async function _eachBounded(items, limit, run) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await run(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// The three halves of a flag change that reach the daemon, each chained per
// (account, folder) so a change and its undo land in the order asked, while a
// long bulk tail in one folder never holds up a single toggle in another:
// - `_flagTails`: the server writes.
// - `_journalTails`: the journal writes. Replay sends the oldest entry first,
//   so the undo's entry must be written after the change's.
// - `vaultTails`: the vault writes, so the undo's never lands under the
//   change's.
// A slot is reserved synchronously, before the call's first await, so an undo
// pressed while the change is still writing always queues behind it.
const _flagTails = new Map();
const _journalTails = new Map();

// Run `run` once every earlier link of `folderKeys` in `tails` has settled
// (resolved or failed: one failure never stalls the folder). With nothing
// ahead it starts at once, synchronously, as an unchained call would.
function _startNow(run) {
  try {
    return Promise.resolve(run());
  } catch (e) {
    return Promise.reject(e);
  }
}

function _chainOn(tails, folderKeys, run) {
  const ahead = folderKeys.map(k => tails.get(k)).filter(Boolean);
  const link = ahead.length ? Promise.all(ahead).then(run) : _startNow(run);
  const settled = link.catch(() => {});
  for (const k of folderKeys) tails.set(k, settled);
  settled.then(() => {
    for (const k of folderKeys) if (tails.get(k) === settled) tails.delete(k);
  });
  return link;
}

const _chainFlagTail = (folderKeys, run) => _chainOn(_flagTails, folderKeys, run);

/**
 * Forget every chain, for tests only: a case that parks a daemon write for
 * ever would otherwise hold every later case's writes to that folder.
 */
export function _resetFlagChains() {
  _flagTails.clear();
  _journalTails.clear();
  vaultTails.clear();
}

/** Resolves once every flag server half (and vault and journal write) started so far has finished. */
export async function flagTailsSettled() {
  // A server half waits on its journal write, so one pass can miss nothing
  // started before this call; loop in case a settled link started another.
  while (_flagTails.size || _journalTails.size || vaultTails.size) {
    await Promise.all([..._flagTails.values(), ..._journalTails.values(), ...vaultTails.values()]);
  }
}

// Send each group's flag change; clear what landed from the journal. Never
// throws: resolves to the groups that did not land, `{ count, error, journalled }`.
// Offline nothing is sent: the journal entries are replayOps' to finish.
async function _sendFlagGroups(groups) {
  const failed = [];
  for (const g of groups) {
    // The phone engine takes a change offline and queues it itself; there is no journal here to replay.
    if (!import.meta.env.ARIA_PHONE && !useConnectivityStore.getState().online) {
      if (!g.journalled) failed.push({ count: g.uids.length, error: new Error('errors.daemonUnavailable'), journalled: false });
      continue;
    }
    const { account, accountId, mailbox, uids, rows, arg } = g;
    if (g.graph) {
      const landedAt = new Set();
      let error = null;
      let misses = 0;
      await _eachBounded(uids, GRAPH_FLAG_CONCURRENCY, async (uid, i) => {
        try {
          await _setFlagOnServer(account, accountId, mailbox, uid, arg.flags, arg.action, rows[i]);
          landedAt.add(i);
        } catch (e) {
          console.error(`[applyFlag] Graph ${arg.flags} ${arg.action} failed for ${accountId}/${mailbox}/${uid}, left in the journal:`, e);
          error ??= e;
          misses++;
        }
      });
      const landed = uids.filter((_, i) => landedAt.has(i));
      if (landed.length) await db.clearOps({ id: g.journalId, op: 'flag', accountId, mailbox, uids: landed, arg });
      if (misses) failed.push({ count: misses, error, journalled: g.journalled });
      continue;
    }
    try {
      let answered = uids;
      if (uids.length === 1) {
        await _setFlagOnServer(account, accountId, mailbox, uids[0], arg.flags, arg.action, rows[0]);
      } else {
        const res = await api.updateEmailFlagsBatch(account, uids, arg.flags, arg.action, mailbox);
        if (res && res.success === false) throw new Error(res.error || 'flag batch refused');
        // `done` and `skipped` (import-range, never sent) are answered; a uid
        // in neither stays owed, and is said as not changed yet.
        if (Array.isArray(res?.done)) answered = [...res.done, ...(res.skipped || [])];
      }
      if (answered.length) await db.clearOps({ id: g.journalId, op: 'flag', accountId, mailbox, uids: answered, arg });
      const said = new Set(answered.map(Number));
      const owed = uids.filter(uid => !said.has(Number(uid)));
      if (owed.length) {
        console.warn(`[applyFlag] ${arg.flags} ${arg.action}: ${owed.length} of ${uids.length} not confirmed for ${accountId}/${mailbox}, left in the journal`);
        failed.push({ count: owed.length, error: new Error('errors.flagNotConfirmed'), journalled: g.journalled });
      }
    } catch (e) {
      console.error(`[applyFlag] ${arg.flags} ${arg.action} failed for ${accountId}/${mailbox} (${uids.length}), left in the journal:`, e);
      failed.push({ count: uids.length, error: e, journalled: g.journalled });
    }
  }
  return failed;
}

// One line for every flag write that did not land. A journalled one is still
// owed and replayOps keeps sending it, so it is a warning, not a failure.
function _reportFlagFailures(useMailStore, failed) {
  if (!failed.length) return;
  const { error } = failed[0];
  if (failed.every(f => f.journalled)) {
    const count = failed.reduce((n, f) => n + f.count, 0);
    const why = String(tErr(error)).trim().replace(/[.。]+$/u, '');
    const message = tr('svc.messageMutations.flagNotYet', { count, error: why });
    useMailStore.setState({ error: message, errorType: 'warning', errorTypeFor: message });
    return;
  }
  useMailStore.setState({ error: tr('svc.messageMutations.couldChangeFlagServer', { error: tErr(error) }) });
}

/**
 * Land one flag change for `targets` everywhere it renders, in the vault, in
 * the journal and on the server — in that order.
 *
 * Rows first because the user is watching them; the journal before the server,
 * because a reload between the two must not lose the intent; the server last,
 * one journal entry and one write per (account, folder): a batch `UID STORE`
 * on IMAP, at most four requests in flight on Graph (no batch there). An
 * import-range uid (a local-only mbox import) is left out of both.
 *
 * Offline (the connectivity store's verdict) the journal entry is left in
 * place and the round-trip skipped — replayOps sends it once the link is back.
 * A server failure leaves the entry too: only success clears it, for the same
 * reason, and says once that MailVault keeps trying. A Graph entry carries
 * `graph: true`, which is how replayOps knows to send it through Graph.
 *
 * A change settles once the rows are painted and the journal is written; the
 * vault write and the server half run behind it, and a server failure is still
 * said in the error banner. Journal, vault and server writes of one folder each
 * run one at a time, in order (flagTailsSettled), so a change and its undo
 * cannot land in the wrong order anywhere, and a single toggle never waits on
 * another call's bulk server half.
 *
 * `targets` are already-resolved locations: [{ account, accountId, mailbox, uid }].
 * A target with `named: true` names its folder from the vault itself (a Notes
 * to Self copy), so its vault copy is written without a row to prove it; the
 * undo reverses the same targets, so it writes the vault copy back too.
 * `undoable` fills the undo slot with the reverse change — only for the two
 * flags the user sets deliberately, and only over the rows this call actually
 * changes. The reverse itself passes false, or Cmd+Z would ping-pong.
 * `detachTail` is for a mark nobody asked for (the auto mark-read on open): the
 * call settles once the rows are painted, and the vault write, the journal,
 * the server and the journal clear run as a detached task behind
 * it, off the click path that is waiting to show a body. Nothing in that task
 * raises into the caller or into the error banner: a failure is logged, and the
 * journal entry it leaves behind is what finishes the change (replayOps).
 */
export async function applyFlagToTargets(targets, flag, on, { undoable = true, detachTail = false } = {}) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  if (_restoreInFlight || _restoredUids.size) {
    targets = await Promise.all(targets.map(async t => ({ ...t, uid: await keyAfterUndo(get, t.uid, t.accountId, t.mailbox) })));
  }
  const state = get();
  if (!targets.length) return;

  const targetKeys = new Set(targets.map(t => `${t.accountId}-${t.mailbox}-${t.uid}`));
  const map = (flags) => withFlag(flags, flag, on);

  // Read the flags the rows carry NOW, before the mapping below rewrites them:
  // the undo covers only the messages this call moves. Marking ten selected
  // messages read when three already were is a change to seven, and undoing it
  // must not mark those three unread. A target with no row on screen counts as
  // changed — the conservative half, since the offer then does put it back.
  // uid first: it rules out nearly every row of a five-figure list for free.
  const targetUids = new Set(targets.flatMap(t => [t.uid, String(t.uid), Number(t.uid)]));
  const rowFlags = new Map();
  const priorRows = new Map();
  for (const e of resolvePool(state)) {
    if (!targetUids.has(e.uid)) continue;
    const k = emailScopeKey(e, state);
    if (k && !rowFlags.has(k)) { rowFlags.set(k, e.flags); priorRows.set(k, e); }
  }
  const changed = targets.filter(t =>
    (rowFlags.get(`${t.accountId}-${t.mailbox}-${t.uid}`)?.includes(flag) ?? !on) !== on);

  // A hand-set read state outranks the open message's mark-read countdown.
  if (flag === '\\Seen') cancelPendingMarkRead(targetKeys);

  // Every container the message is in: the lists (vault-only rows are in
  // `localEmails`, the INBOX list's merged Sent copies in `sentEmails`), the
  // open reader and thread, the body cache (which freezes the flags a message
  // had when it was fetched, so a reopen of an uncorrected entry paints the
  // state from before this change), a search's rows and the Notes board. The
  // derived list is re-derived below.
  patchEverywhere(targetKeys, (row) => _flagRow(row, map), { skipDerived: true });
  // The INBOX badge moves by one per message whose read state this changed, and
  // only one whose row told us its old state: a hit no list holds says nothing
  // (unreadCounts). A list that is the whole INBOX recounts over it below.
  if (flag === '\\Seen') {
    const moved = changed
      .map(t => ({ accountId: t.accountId, mailbox: t.mailbox, row: priorRows.get(`${t.accountId}-${t.mailbox}-${t.uid}`) }))
      .filter(e => e.row);
    void shiftInbox(moved, on ? -1 : 1, 'changedReadState');
  }
  _refreshAfterFlagChange(useMailStore);

  // The rows have changed; offer the change back. Only the two flags the user
  // sets deliberately — \Answered and $Forwarded are stamped BY sending, and
  // their callers pass `undoable: false` anyway. The reverse is not itself an
  // action to undo, or Cmd+Z would ping-pong forever.
  if (undoable && changed.length && (flag === '\\Seen' || flag === '\\Flagged')) {
    get().setUndo({
      labelKey: flag === '\\Seen'
        ? (on ? 'undo.markedRead' : 'undo.markedUnread')
        : (on ? 'undo.starred' : 'undo.unstarred'),
      labelParams: { count: changed.length },
      run: () => applyFlagToTargets(changed, flag, !on, { undoable: false }),
    });
  }

  const finish = async () => {
    // The vault copies are written whatever the server says — a vault-only
    // message has no server copy to fail against, and the rows on screen have
    // already changed — and written ONCE per folder, not once per message.
    const byFolder = new Map();
    for (const t of targets) {
      const k = `${t.accountId}|${t.mailbox}`;
      if (!byFolder.has(k)) byFolder.set(k, { ...t, uids: [], namedUids: [] });
      byFolder.get(k).uids.push(t.uid);
      if (t.named) byFolder.get(k).namedUids.push(t.uid);
    }
    for (const f of byFolder.values()) {
      _persistVaultFlags(useMailStore, f.accountId, f.mailbox, f.uids, flag, on, f.namedUids);
    }

    const action = on ? 'add' : 'remove';
    // The server half, one journal entry and one write per (account, folder):
    // a bulk mark of 284 rows used to be 284 entries, 284 round trips and 284
    // clears, serial, with the click waiting on all of them.
    const groups = new Map();
    for (const t of targets) {
      // A vault-only row has no server copy, and its uid is a pseudo-uid the
      // server would refuse — journalling it files an op that can never be
      // finished, and the replay carries it until it has failed once. The vault
      // write above has already landed, which for this row is the whole change.
      // Same guard deleteEmailFromServer applies before it journals a delete.
      // A message in a vault-only folder is the same case: no server holds the
      // folder, so a journalled flag on it would be replayed and refused forever.
      // `serverless`: the caller knows no server holds this one (a row the server
      // has lost, an Insights note).
      if (t.serverless || t.emailObj?.source === 'local-only' || t.emailObj?._localStaged
        || isLocalMailbox(state.localFolders, t.accountId, t.mailbox)) continue;
      const graph = !import.meta.env.ARIA_PHONE && isGraphAccount(t.account);
      // An import-range uid: a local-only mbox import re-filed into a server
      // folder after a Graph to IMAP switch. No server holds it, and Outlook
      // answers BAD for the whole set it is in. Its vault copy is the change.
      if (!graph && isImportUid(t.uid)) {
        console.log('[applyFlag] %s/%s/%s is a local-only import: vault only', t.accountId, t.mailbox, t.uid);
        continue;
      }
      const k = `${t.accountId}|${t.mailbox}`;
      if (!groups.has(k)) {
        groups.set(k, {
          account: t.account, accountId: t.accountId, mailbox: t.mailbox, graph, uids: [], rows: [],
          // `graph` is part of the entry's identity: replayOps sends it through
          // the Graph write, and never mistakes it for an IMAP one.
          arg: graph ? { flags: [flag], action, graph: true } : { flags: [flag], action },
        });
      }
      const g = groups.get(k);
      g.uids.push(t.uid);
      // The id the caller already resolved rides on the row, so the Graph
      // write does not look it up (and relist the folder) a second time.
      g.rows.push(t.graphId ? { ...t.emailObj, _graphId: t.graphId } : t.emailObj);
    }
    if (!groups.size) return;

    // Both slots are reserved here, before the first await, so an undo
    // pressed while this change is still journalling queues behind it.
    //
    // The journal before the server: a reload between the two must not lose
    // the intent, and only success clears it (replayOps sends whatever is
    // left, offline or refused). Journal writes of one folder run one at a
    // time, in order: replay sends the oldest entry first.
    const keys = [...groups.keys()];
    const journalled = _chainOn(_journalTails, keys, async () => {
      for (const g of groups.values()) {
        // The id names this entry to its clear: a later change with the same
        // arg is another entry, and must keep its uids.
        g.journalId = await db.queueOp({ op: 'flag', accountId: g.accountId, mailbox: g.mailbox, uids: g.uids, arg: g.arg });
        g.journalled = g.journalId != null;
      }
    });
    // One server half per folder at a time, in the order they were asked for:
    // a change still in flight and its undo must not race to the server.
    const tail = _chainFlagTail(keys, async () => {
      await journalled;
      return _sendFlagGroups([...groups.values()]);
    });
    const report = (failed) => { if (!detachTail) _reportFlagFailures(useMailStore, failed); };
    // The call settles once its rows are painted and its journal written; the
    // server half runs behind it and reports into the error banner. A single
    // toggle too: it must not wait on another call's bulk tail in its folder.
    tail.then(report).catch(e => console.warn('[applyFlag] server half failed:', e));
    await journalled;
  };

  if (!detachTail) return finish();
  // Started, not awaited: its first await (the journal write) is where the
  // caller gets control back, and whatever it throws goes to the log.
  finish().catch(e => console.warn('[applyFlag] %s %s not finished, left to the journal:', flag, on ? 'add' : 'remove', e));
}

/**
 * The same change, addressed by selection key.
 *
 * Which message each key names — account, folder, uid — is resolved once, up
 * front, so that every write below follows it: the rows on screen, the vault
 * copies, the journal and the server. The folder comes from the row, not the
 * view (the resolver the delete workflows use): the INBOX list merges the
 * account's Sent copies in, and a uid names a message only inside one folder,
 * so a `UID STORE` against INBOX for a merged Sent row would flag INBOX's own
 * message under that number.
 *
 * In-folder rows first. A single folder's list keys its selection by bare uid,
 * which cannot say which of two same-numbered rows was ticked; the folder on
 * screen owns the number, and a merged Sent copy answers only when no
 * in-folder row carries it. ponytail: the key itself naming the folder, as the
 * unified list's does, is the real fix for that ambiguity.
 */
export async function applyFlagToKeys(keys, flag, on, opts) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();
  if (_restoreInFlight || _restoredUids.size) keys = await _keysAfterUndo(get, keys);
  const state = get();

  const emailMap = indexRows(resolvePool(state), e => selectionKey(e, state));
  const targets = [];
  for (const key of keys) {
    const ctx = _resolveKeyContext(key, state, emailMap, { require: false });
    if (!ctx) {
      console.warn('[applyFlag] skipped a row that names no account:', key);
      continue;
    }
    // A message whose row is not loaded (the bulk modal ticks a folder's whole
    // cache) has no row to prove its folder to the vault write, and its key
    // does: a full key names the folder, and a bare uid names the folder on
    // screen (a merged Sent copy is always keyed in full, so it is never one).
    // The server write goes to the same place.
    const named = !ctx.emailObj && (!!_parseSelKey(key).mailbox || !spansMailboxes(state));
    targets.push({ key, ...ctx, ...(named ? { named: true } : {}) });
  }

  // Same hold as applySeenLocally's: these rows stop matching the unread
  // filter the moment this lands, and a bulk "mark read" that emptied the list
  // it was run from is the same defect at scale. The keys here are already
  // selection keys.
  if (flag === '\\Seen' && on) state.keepVisibleWhileUnreadFiltered(keys);

  // A bulk path hands the selection back empty, as mark read always has. A
  // single row acted on while an unrelated bulk selection is live is NOT that,
  // so the selection is only cleared when these keys ARE the selection.
  const selected = state.selectedEmailIds;
  // A delayed automatic mark-read must not consume the user's selection.
  if (opts?.undoable !== false && keys.length && new Set(keys).size === selected.size && keys.every(k => selected.has(k))) {
    useMailStore.setState({ selectedEmailIds: new Set(), selectedEmailSnapshots: new Map() });
  }

  return applyFlagToTargets(targets, flag, on, opts);
}


// ── bulk mark read/unread workflow ──

async function _markSelected(read) {
  const { useMailStore } = await import('./boundStore');
  const { selectedEmailIds } = useMailStore.getState();
  if (selectedEmailIds.size === 0) return;
  return applyFlagToKeys([...selectedEmailIds], '\\Seen', read);
}

export const markSelectedAsRead = () => _markSelected(true);
export const markSelectedAsUnread = () => _markSelected(false);


// ── star (\Flagged) ──

export async function setSelectedFlagged(on) {
  const { useMailStore } = await import('./boundStore');
  const { selectedEmailIds } = useMailStore.getState();
  if (selectedEmailIds.size === 0) return;
  return applyFlagToKeys([...selectedEmailIds], '\\Flagged', on);
}

/**
 * Flip one row's star. `key` is that row's selection key — a bare uid in a
 * single folder's list, the full `account:mailbox:uid` in a spanning one.
 *
 * The current state is read off the row (or the open copy, for a message whose
 * row has scrolled out of the loaded window), and compared as a string: a bare
 * uid key arrives as a number from the row and as a string from a data
 * attribute, and `7 === '7'` is false.
 *
 * A saved view's rows (the Starred view among them) come from the daemon and
 * live in searchStore's `searchResults`, never in any of the three lists
 * above — so a click there used to find no row at all. `row` fell back to
 * `undefined`, and `!undefined?.flags?.includes(...)` is `true` whatever the
 * message's real state, so the toggle always tried to ADD the star: an
 * already-starred row got the no-op "add" it already had, and the toast
 * announced it had been starred rather than removed. `resolvePool` is the
 * same pool `applyFlagToKeys` reads to resolve the target's account and
 * folder, so the two agree on which way this message is going.
 */
export async function toggleFlagged(key) {
  const { useMailStore } = await import('./boundStore');
  const state = useMailStore.getState();
  const sameKey = (e) => String(selectionKey(e, state)) === String(key);
  const row = resolvePool(state).find(sameKey);
  const on = !row?.flags?.includes('\\Flagged');
  return applyFlagToKeys([key], '\\Flagged', on);
}


// ── \Answered / $Forwarded — the message a reply or forward answered ──

// `replyTo` is the open copy the viewer handed compose — stamped
// _accountId/_mailbox by selectEmail when the reply started from the reading
// pane, but NOT when it started from a row menu: `replyTarget` there merges a
// plain list row with its resolved body, and a single-folder list's rows
// carry no such stamp. `resolveEmailLocation` is the same fallback every other
// flag path uses for an unstamped row — the active account/mailbox, which for
// a row menu action is exactly where that row lives. A message that never
// reached a server, or whose location cannot be resolved at all (a foreign
// account's untagged row), is left alone: there is nothing to write to, and
// guessing the folder would flag another message under the same number.
// Not undoable — the user asked to send, not to set a flag.
async function _flagRepliedTo(replyTo, flag) {
  if (!replyTo || typeof replyTo.uid !== 'number' || replyTo._localStaged || replyTo.source === 'local-only') return;
  const { useMailStore } = await import('./boundStore');
  const state = useMailStore.getState();
  const loc = resolveEmailLocation(replyTo, state);
  if (!loc) return;
  const account = state.accounts.find(a => a.id === loc.accountId);
  if (!account) return;
  return applyFlagToTargets(
    [{ account, accountId: loc.accountId, mailbox: loc.mailbox, uid: replyTo.uid }],
    flag, true, { undoable: false },
  );
}

export const markAnswered = (replyTo) => _flagRepliedTo(replyTo, '\\Answered');
export const markForwarded = (replyTo) => _flagRepliedTo(replyTo, '$Forwarded');


// ── shared per-key context resolution ──
//
// The bulk read-state and delete workflows need the same thing per selected
// key: unwind a unified-inbox composite key (or a plain uid) into the real
// uid, account, mailbox and — if we have one — the matching email object.
// `emailMap` is supplied by the caller since each builds it from a different
// set of arrays (see purgeEverywhere's comment on why it also includes
// `localEmails`).

function _resolveKeyContext(key, state, emailMap, { require = true } = {}) {
  const isUnified = spansMailboxes(state);
  // `require` is what happens to a key that names no account: the actions that
  // destroy a message (delete, purge) refuse the whole batch rather than guess
  // a folder, and the ones that do not (save, mark, move) skip the row and go
  // on. Guessing was the original bug — it aimed the mutation at the active
  // account's INBOX under the raw uid, i.e. at somebody else's message.
  let ctx = null;
  if (isUnified) {
    try {
      // Not `_resolveUnifiedContext`: a FULL key still names its own account
      // and folder after the row has left every list, and that case resolves
      // in both modes. Only a key that names nothing at all throws.
      ctx = requireUnifiedContext(key, state);
    } catch (e) {
      if (require) throw e;
      return null;
    }
  }
  // A full key names its account and folder itself (a merged Sent copy in a
  // single folder's list gets one — see selectionKey); a bare uid names the
  // view's.
  const parsed = _parseSelKey(key);
  const uid = ctx?.uid ?? parsed.uid;
  const accountId = ctx?.accountId || parsed.accountId || state.activeAccountId;
  const emailObj = emailMap.get(key);
  // The row's own folder where it names one — `_mailbox`, or the Sent path
  // for a copy the INBOX list merged in — the key's, and the view's otherwise.
  const rawMailbox = ctx?.mailbox || resolveEmailLocation(emailObj, state)?.mailbox || parsed.mailbox || state.activeMailbox;
  const mailbox = rawMailbox === 'UNIFIED' ? 'INBOX' : rawMailbox;
  const account = ctx?.account || state.accounts.find(a => a.id === accountId);
  return { uid, accountId, mailbox, account, emailObj, tombstone: `${accountId}|${mailbox}|${uid}` };
}


// ── deleteSelectedFromServer workflow ──

// The ticked selection, in one deleteMessages call. Returns `{ deleted }`, the
// undo records of what reached Trash (or the bin).
export async function deleteSelectedFromServer() {
  const { useMailStore } = await import('./boundStore');
  // A ticked row an undo put back keeps its selection key through the rewrite
  // to its new uid (_rekeyRestored), so the selection is read after the wait.
  await _restoreInFlight;
  const keys = Array.from(useMailStore.getState().selectedEmailIds);
  if (keys.length === 0) return { deleted: [] };
  const { outcomes } = await deleteMessages(keys.map(key => ({ key })));
  return { deleted: outcomes };
}


// ── purgeEverywhere workflow ──
//
// A message can live in three places: the IMAP server, the local vault Maildir,
// and the external backup mirror. Every existing delete verb touches exactly
// one of them, which is why deleting an archived message in Spam looks like a
// no-op — the server copy goes, the vault copy stays and re-renders.
//
// Order matters: server first, and a uid whose server delete FAILED keeps its
// local copies. Deleting the only backup of a message that is still sitting on
// the server is data loss the user never asked for; leaving a stale local copy
// is merely untidy, and the next reconcile fixes it.

// Capture before even the store import/Undo wait can yield. Callers holding a
// reader row pass its captured Scope; a selection uses its retained companion.
export function purgeEverywhere(keys, opts = {}) {
  const state = nativePurgeStore.getState();
  if (import.meta.env.ARIA_PHONE) return _phonePurge(state, opts.scope?.keys ?? keys);
  const scope = opts.scope || captureBulkScope(keys, state, opts.rows);
  return _nativePurge(scope, opts);
}

// The phone's engine takes the server's copy and the archived file in one action, and retries it
// from its own queue (preview/workspace.js act).
async function _phonePurge(state, keys) {
  await state.deleteMessages(keys.map(key => ({ key })), { everywhere: true });
  return { deleted: keys.length, failed: 0, queuedBackup: 0, needsResync: 0 };
}

// The native manager runs one operation at a time and throws for a second.
// A delete clicked while another is on the wire has already left the list; it
// queues here instead of throwing, so its row neither comes back nor rejects.
let _purgeTail = Promise.resolve();
function _purgeInTurn(run) {
  const turn = _purgeTail.then(run);
  _purgeTail = turn.catch(() => {});
  return turn;
}

// The proved copies (`views.copies`) the messages a purge names have in other
// folders, `{ hint, of }`: `of` is the hint each is a copy of; `unproved`
// counts the possible ones nothing proved, which stay, and `unchecked` says
// the look-up failed, so all of them do. The daemon is
// told which message was read under each uid, and a copy that does not carry
// that message's id is not one.
async function _otherCopies(hints) {
  const named = new Map(hints.map(hint => [_targetId(hint), hint]));
  const messageId = hint => (hint?.messageId ? normalizeMessageId(hint.messageId) : '');
  const asked = hints.filter(messageId);
  if (!asked.length) return { copies: [], unproved: 0 };
  const { otherCopies } = await _viewStore();
  const { rows, unproved, unchecked } = await otherCopies(asked.map(({ accountId, mailbox, uid, messageId, nativeIdentity }) => ({ accountId, mailbox, uid, messageId, nativeIdentity })));
  const copies = rows.map(row => ({ hint: captureSelectionSnapshot(row, row.accountId, row.mailbox),
    of: row.copyOf && named.get(_targetId({ accountId: row.accountId, ...row.copyOf })) }))
    .filter(({ hint, of }) => hint && of && !named.has(_targetId(hint)) && messageId(hint) === messageId(of));
  return { copies, unproved, unchecked };
}

// The vault copies the daemon left with these messages (`keptTwins`), each once,
// but for those in `gone`: a copy the look-up proved goes in a run of its own.
function _keptTwins(hints, outcomes, gone) {
  const kept = new Set(hints.flatMap(hint => (outcomes.get(originalTargetId(hint))?.keptTwins || [])
    .map(twin => _targetId({ ...twin, accountId: hint.accountId }))));
  for (const hint of gone) kept.delete(_targetId(hint));
  return kept.size;
}

async function _nativePurge(originalScope, { onProgress, panel = originalScope.keys.length > 1 } = {}) {
  const store = nativePurgeStore;
  const get = () => store.getState();
  if (!originalScope.keys.length) return { deleted: 0, failed: 0, queuedBackup: 0, needsResync: 0 };
  let scope = originalScope;
  if (_restoreInFlight || _restoredUids.size) {
    await _restoreInFlight;
    const keys = originalScope.keys.map(key => keyAfterUndo(get, key, originalScope.accountId, originalScope.mailbox));
    // A new UID needs its own proven Undo companion. Never transplant the old
    // generation/provider evidence or repair it from today's visible rows.
    const unchanged = new Set(keys.filter((key, i) => key === originalScope.keys[i]));
    const hints = originalScope.targetHints.filter(hint => unchanged.has(hint.uid)
      || unchanged.has(`${hint.accountId}:${hint.mailbox}:${hint.uid}`));
    // COPYUID alone never proves a new original, and a current companion
    // under that UID may belong to an unrelated selected replacement.
    scope = { ...originalScope, keys, targetHints: hints };
  }
  const { useSearchStore } = await import('../../stores/searchStore');
  const searchBefore = useSearchStore.getState();
  const searchRowsBefore = [...(searchBefore.searchResults || [])];
  get().clearUndo();
  const sameHint = (row, hint, state) => {
    const at = resolveEmailLocation(row, state);
    const actual = at && captureSelectionSnapshot(row, at.accountId, at.mailbox);
    return actual && originalTargetId({ ...actual, localIdentity: null }) === originalTargetId({ ...hint, localIdentity: null });
  };
  // Missing evidence on an archived duplicate is not evidence of a new
  // message. Known conflicting identity vetoes the bound original.
  const contradictsHint = (row, hint, state) => {
    const at = resolveEmailLocation(row, state);
    const actual = at && captureSelectionSnapshot(row, at.accountId, at.mailbox);
    // A hint without native identity (a view's or a search's vault hit) is
    // missing evidence too, not a conflict with the folder row's identity.
    return actual && ((actual.nativeIdentity && hint.nativeIdentity && originalTargetId(actual.nativeIdentity) !== originalTargetId(hint.nativeIdentity))
      || (actual.messageIdPresent && hint.messageIdPresent && actual.messageId !== hint.messageId)
      || (actual.graphId && actual.graphId !== hint.graphId)
      || (actual.jmapId && actual.jmapId !== hint.jmapId));
  };
  const live = get();
  const pool = resolvePool(live);
  const rowsById = new Map();
  for (const row of pool) {
    const id = _rowId(row, live);
    if (!rowsById.has(id)) rowsById.set(id, []);
    rowsById.get(id).push(row);
  }
  const hintsById = new Map(scope.targetHints.map(hint => [_targetId(hint), hint]));
  // The row the user saw, for proving a message with no Message-ID (purgeResync).
  const seenRow = hint => (rowsById.get(_targetId(hint)) || []).find(row => sameHint(row, hint, live));
  // Keep offscreen originals eligible; a known replacement under the same
  // numeric key must not be optimistically hidden.
  const targets = scope.targetHints.filter(hint => {
    const rows = rowsById.get(_targetId(hint)) || [];
    return (!rows.length || rows.some(row => sameHint(row, hint, live)))
      && !rows.some(row => contradictsHint(row, hint, live));
  }).map(hint => ({ ...hint, tombstone: _targetId(hint) }));
  const originalHints = new Set(scope.targetHints.map(originalTargetId));
  const consumedKeys = scope.keys.filter(key => {
    const snapshot = live.selectedEmailSnapshots?.get(key);
    return snapshot && originalHints.has(originalTargetId(snapshot));
  });
  // The rows leave the list, and a view's hits, at the click: nothing on
  // screen waits for a daemon round trip. Then the journal, before anything is
  // sent, so a quit, a reload or a run that never lands leaves the purge owed
  // (replayOps retries it, Settings › Unfinished server actions lists it),
  // never dropped. Graph and vault-only folders are not journalled: replayOps
  // cannot act on either, so those keep the restore-on-failure contract below.
  const hidden = _hideDeleted(store, targets, { keys: consumedKeys });
  await pruneSearchResults(targets.map(({ accountId, mailbox, uid, messageId }) => ({ accountId, mailbox, uid, messageId })));
  const journal = [];
  // Each entry's id names it to its own clear (another purge can share its arg).
  const journalIds = [];
  const owe = async hints => {
    const entries = _purgeJournal(hints, live);
    journal.push(...entries);
    journalIds.push(...await Promise.all(entries.map(entry => db.queueOp(entry))));
  };
  const owed = owe(targets.map(target => hintsById.get(_targetId(target))));
  // The copies go too: the ones in other folders are looked up while
  // there is a message to compare them with, and hide with it (a view lists the
  // next copy of a message whose listed one went).
  const messages = scope.keys.length;
  const { copies, unproved, unchecked } = await _otherCopies(targets.map(target => hintsById.get(_targetId(target))));
  if (copies.length) {
    const more = copies.map(({ hint }) => ({ ...hint, tombstone: _targetId(hint) }));
    for (const { hint } of copies) hintsById.set(_targetId(hint), hint);
    targets.push(...more);
    hidden.removed.push(..._hideDeleted(store, more).removed);
    useSearchStore.getState().removeSearchResults(copies.map(({ hint }) => _resultKey(hint)));
  }
  await owed;
  // The rows stay hidden through every try. A target the daemon could not
  // finish (no proof, the server or local step not complete) or a run that
  // failed outright goes again after QUIET_RETRY's wait, outside the queue
  // turn so later deletes are not held behind the wait. A refused or skipped
  // target is the daemon's answer, not a hiccup: it is not retried. Each
  // outcome is filed under its original hint, the latest try winning.
  const outcomes = new Map();
  const purge = async (whole, show, progress) => {
    let result = null;
    let failure;
    let runScope = whole;
    for (let retry = 0; ; retry++) {
      let operation;
      failure = undefined;
      try {
        operation = await _purgeInTurn(async () => {
          // A quiet retry of the leftovers does not bring the corner panel back.
          const run = await bulkOperationManager.start({ type: 'delete_everywhere', scope: runScope, panel: show && !retry, onProgress: progress });
          // A row cached before native identity existed is refused as "needs resync":
          // sync its mailbox, re-prove the row and run once more rather than drop the delete.
          try { return await retryAfterResync(run, runScope, progress, show && !retry, seenRow); }
          catch (error) { console.warn('[purgeEverywhere] retry after resync failed:', error); return run; }
        });
      } catch (error) { failure = error; }
      for (const outcome of operation?.outcomes || []) outcomes.set(originalTargetId(outcome.hint), outcome.target);
      const again = failure ? runScope.targetHints
        : runScope.targetHints.filter(hint => _purgeGoesAgain(outcomes.get(originalTargetId(hint))));
      if (operation?.result) result = _mergePurgeResult(result, operation.result, retry ? runScope.targetHints.length : 0);
      if (!again.length || retry >= QUIET_RETRY.retries) return { result, failure };
      await _wait(quietRetryDelay(retry));
      const ids = new Set(again.map(_targetId));
      runScope = { ...runScope, targetHints: again, keys: runScope.keys.filter(key => {
        const p = _parseSelKey(key);
        return ids.has(_targetId({ accountId: p.accountId || scope.accountId, mailbox: p.accountId ? p.mailbox : scope.mailbox, uid: p.uid }));
      }) };
    }
  };
  let { result, failure } = await purge(scope, panel, op => onProgress?.({ ...op, phase: op.currentPhase }));
  const originals = scope.targetHints;
  // A copy goes only after the daemon proved the message it is a copy of, and
  // is journalled only then: a replay must never take it on its own.
  const proved = copies.filter(({ of }) => {
    const outcome = outcomes.get(originalTargetId(of));
    // Already gone: archived elsewhere, say, its copy still in All Mail.
    return outcome?.alreadyGone || (outcome?.proof && !outcome.refused && !outcome.skipped);
  }).map(({ hint }) => hint);
  if (proved.length) {
    await owe(proved);
    const keys = proved.map(hint => `${hint.accountId}:${hint.mailbox}:${hint.uid}`);
    scope = { ...scope, targetHints: [...scope.targetHints, ...proved], keys: [...scope.keys, ...keys] };
    const rest = await purge({ spans: true, keys, targetHints: proved }, false);
    failure = failure || rest.failure;
    if (rest.result) {
      // Told in messages: a copy that went with its message is not one more.
      result = result && { ...result, failed: result.failed + (rest.result.failed || 0),
        queuedBackup: result.queuedBackup + (rest.result.queuedBackup || 0), needsResync: result.needsResync + (rest.result.needsResync || 0) };
    }
  }
  const journalled = new Set(journal.flatMap(entry => entry.uids.map(uid => _targetId({ ...entry, uid }))));
  const restore = new Set();
  const replaced = new Set();
  for (const target of targets) {
    const outcome = outcomes.get(originalTargetId(hintsById.get(_targetId(target))));
    // A count, finished frame or empty Active is never row-level evidence. A
    // target the daemon found already deleted (a row that outlived the first
    // delete) is the one skipped outcome that is proof: the row stays gone.
    if (!outcome) restore.add(_targetId(target));
    else if (outcome.alreadyGone) continue;
    else if (outcome.refused || outcome.skipped || !outcome.proof
        || (outcome.proof.kind === 'server' && outcome.server !== 'complete')
        || (outcome.proof.kind === 'local' && outcome.local !== 'complete')) restore.add(_targetId(target));
  }
  const hintsByGroup = new Map();
  for (const hint of scope.targetHints) {
    const key = JSON.stringify([hint.accountId, hint.mailbox]);
    if (!hintsByGroup.has(key)) hintsByGroup.set(key, []);
    hintsByGroup.get(key).push(hint);
  }
  const groups = new Map();
  for (const group of groupBulkTargets(scope.keys, scope).groups) groups.set(JSON.stringify([group.accountId, group.mailbox]), group);
  for (const hint of groups.values()) {
    const [vault, localEmails, meta] = await Promise.all([
      db.getVaultUidSets(hint.accountId, hint.mailbox).catch(() => null),
      db.getLocalEmails(hint.accountId, hint.mailbox).catch(() => null),
      db.getEmailHeadersMeta(hint.accountId, hint.mailbox).catch(() => null),
    ]);
    const current = get();
    setArchivedGroup(hint.accountId, hint.mailbox, vault?.archived ?? null);
    if (current.activeAccountId === hint.accountId && current.activeMailbox === hint.mailbox) {
      store.setState({ savedEmailIds: vaultKeys(hint.accountId, hint.mailbox, vault?.saved) ?? current.savedEmailIds,
        archivedEmailIds: vaultKeys(hint.accountId, hint.mailbox, vault?.archived) ?? current.archivedEmailIds,
        localEmails: localEmails ?? current.localEmails });
    }
    const native = meta?.nativeIdentity;
    if (native) for (const original of hintsByGroup.get(JSON.stringify([hint.accountId, hint.mailbox])) || []) {
      if (original.nativeIdentity && originalTargetId(native) !== originalTargetId(original.nativeIdentity)) {
        restore.delete(_targetId(original));
        replaced.add(_targetId(original));
      }
    }
  }
  const now = get();
  const currentRows = new Map();
  for (const row of resolvePool(now)) {
    const id = _rowId(row, now);
    if (!currentRows.has(id)) currentRows.set(id, []);
    currentRows.get(id).push(row);
  }
  for (const hint of scope.targetHints) {
    if ((currentRows.get(_targetId(hint)) || []).some(row => contradictsHint(row, hint, now))) replaced.add(_targetId(hint));
  }
  // Still owed after the last try: a journalled target the daemon could not
  // finish, or every journalled target of a run that failed outright. Its row
  // stays gone and its entry stays queued; nothing is said now (the daily
  // reminder and Settings › Unfinished server actions are where it shows).
  const queued = new Map();
  for (const target of targets) {
    const id = _targetId(target);
    const outcome = outcomes.get(originalTargetId(hintsById.get(id)));
    if (!journalled.has(id) || replaced.has(id)) continue;
    if ((failure && !outcome) || _purgeQueueable(outcome, hintsById.get(id))) {
      queued.set(id, outcome?.lastError || String(failure?.message || failure || 'errors.bulkWorkerUnavailable'));
      restore.delete(id);
    }
  }
  const safe = hidden.removed.filter(item => {
    const hint = hintsById.get(_targetId(item));
    return hint && restore.has(_targetId(item)) && sameHint(item.row, hint, hidden.before)
      && !(currentRows.get(_targetId(hint)) || []).some(row => contradictsHint(row, hint, now));
  });
  _reinsertRestored(store, safe);
  // Lift only this run's tombstones for unproved/refused outcomes, including
  // offscreen rows. Restoring the row itself also checks its original identity.
  const tombstones = new Set(get().deleteTombstones);
  for (const target of targets) {
    if (queued.has(_targetId(target))) continue;
    const outcome = outcomes.get(originalTargetId(hintsById.get(_targetId(target))));
    if (!outcome || restore.has(_targetId(target)) || replaced.has(_targetId(target)) || outcome.refused || (outcome.skipped && !outcome.alreadyGone) || outcome.local === 'conflict') tombstones.delete(_targetId(target));
  }
  store.setState({ deleteTombstones: tombstones });
  // Everything not still owed is answered: landed, or refused and put back.
  // A refused one keeps its reason (after the clear, which drops reasons) so
  // Settings does not list it among the deleted while the rest are owed.
  await Promise.all(journal.map(async (entry, i) => {
    const answered = entry.uids.filter(uid => !queued.has(_targetId({ ...entry, uid })));
    if (!answered.length) return;
    await db.clearOps({ ...entry, id: journalIds[i], uids: answered });
    for (const uid of answered) {
      const outcome = outcomes.get(originalTargetId(hintsById.get(_targetId({ ...entry, uid }))));
      if (!_purgeLanded(outcome)) db.noteOpFailure({ op: 'purge', accountId: entry.accountId, mailbox: entry.mailbox, uid }, outcome?.lastError || 'errors.bulkIdentityUncertain');
    }
  }));
  for (const [id, message] of queued) {
    const [accountId, mailbox, uid] = id.split('|');
    db.noteOpFailure({ op: 'purge', accountId, mailbox, uid: Number(uid) }, message);
  }
  const search = useSearchStore.getState();
  if (search.searchActive && search.searchGeneration === searchBefore.searchGeneration
      && search.searchQuery === searchBefore.searchQuery && search.searchFilters === searchBefore.searchFilters) {
    const back = searchRowsBefore.filter(row => {
      const hint = hintsById.get(_rowId(row, hidden.before));
      return hint && restore.has(_targetId(hint)) && !replaced.has(_targetId(hint))
        && sameHint(row, hint, hidden.before);
    });
    if (back.length) {
      const { addFrameRows } = await import('../../stores/searchRows');
      const current = useSearchStore.getState();
      // The helper import yielded too: do not resurrect an earlier search.
      if (current.searchGeneration === searchBefore.searchGeneration
          && current.searchQuery === searchBefore.searchQuery && current.searchFilters === searchBefore.searchFilters) {
        const excludedSearchCopies = new Set(current.excludedSearchCopies);
        for (const row of back) excludedSearchCopies.delete(emailKey(row));
        const keys = new Set(current.searchResults.map(emailKey));
        useSearchStore.setState({ ...addFrameRows({ ...current, excludedSearchCopies }, back.filter(row => !keys.has(emailKey(row)))), excludedSearchCopies });
      }
    }
  }
  get().updateSortedEmails();
  // Refresh the view only if it still belongs to the frozen affected scopes.
  if (groups.has(JSON.stringify([get().activeAccountId, get().activeMailbox]))) await get().loadEmails();
  // The open view is run again: what still matches it, and its total.
  void _viewStore().then(({ useViewStore }) => useViewStore.getState().refreshOpenView?.()).catch(() => {});
  viewCountsStale();
  if (failure && !queued.size) throw failure;
  // What stayed is told at the end: the daemon's figure for one run counts copies the next one took,
  // and the look-up and the delete each count a copy nothing proved.
  const copiesKept = Math.max(unproved, _keptTwins(originals, outcomes, proved));
  const { copiesKept: _ofOneRun, ...told } = result || { deleted: 0, failed: messages, queuedBackup: 0, needsResync: messages };
  const settled = { ...splitChangedOutcome(told, originals.map(hint => outcomes.get(originalTargetId(hint)))),
    ...(copiesKept ? { copiesKept } : {}), ...(unchecked ? { copiesUnchecked: true } : {}) };
  if (!queued.size) return settled;
  // A queued target is owed, not failed, and its resync is the queue's to
  // wait for: the toast counts both only over the targets that came back.
  const resyncQueued = result
    ? [...queued.keys()].filter(id => outcomes.get(originalTargetId(hintsById.get(id)))?.needsResync).length
    : queued.size;
  return { ...settled, failed: Math.max(0, (settled.failed || 0) - queued.size),
    needsResync: Math.max(0, (settled.needsResync || 0) - resyncQueued), queued: Math.min(messages, queued.size) };
}

// One journal entry per (account, folder) of a purge, carrying the proof each
// message was captured with: a replay re-sends exactly that, never a guess
// from what the cache holds later.
function _purgeJournal(hints, state) {
  const groups = new Map();
  for (const hint of hints) {
    if (!hint) continue;
    const account = state.accounts?.find(a => a.id === hint.accountId);
    if (!account || isGraphAccount(account) || isLocalMailbox(state.localFolders, hint.accountId, hint.mailbox)) continue;
    const key = JSON.stringify([hint.accountId, hint.mailbox]);
    if (!groups.has(key)) groups.set(key, { op: 'purge', accountId: hint.accountId, mailbox: hint.mailbox, uids: [], arg: { hints: [] } });
    groups.get(key).uids.push(hint.uid);
    groups.get(key).arg.hints.push(hint);
  }
  return [...groups.values()].map(entry => ({ ...entry, arg: { ...entry.arg, ..._queuedList(entry, state) } }));
}

// Which messages a queued delete names, for Settings › Unfinished server
// actions: an entry's `uids` shrink as each one lands, and a landed message's
// header row is pruned, so this is the only record left of what went. Written
// once, when the delete is queued: the journal matches an entry by its arg.
// Deleted = `messages` minus the `uids` still owed. A run past the cap keeps
// the count alone, so the boot read of the journal stays small.
const QUEUED_LIST_CAP = 200;
function _queuedList({ accountId, mailbox, uids }, state) {
  if (uids.length < 2) return {};
  if (uids.length > QUEUED_LIST_CAP) return { total: uids.length };
  const rows = new Map();
  for (const row of resolvePool(state)) {
    const id = _rowId(row, state);
    if (id && !rows.has(id)) rows.set(id, row);
  }
  return {
    total: uids.length,
    messages: uids.map(uid => {
      const row = rows.get(_targetId({ accountId, mailbox, uid }));
      return {
        uid,
        subject: String(row?.subject || '').slice(0, 120),
        from: String(row?.from?.name || row?.from?.address || '').slice(0, 80),
      };
    }),
  };
}

/**
 * Run one journalled purge again (replayOps). The rows are already hidden;
 * this only asks the daemon and says which uids landed and which are still
 * owed. A uid whose proof the entry no longer holds cannot be proved again, so
 * it counts as answered rather than owed forever.
 */
export async function replayPurge({ accountId, mailbox, uids, arg }) {
  const owed = new Set(uids);
  const hints = (arg?.hints || []).filter(hint => hint && owed.has(hint.uid)
    && hint.accountId === accountId && hint.mailbox === mailbox);
  const proved = new Set(hints.map(hint => hint.uid));
  const landed = uids.filter(uid => !proved.has(uid));
  if (!hints.length) return { landed, kept: [], error: null };
  // A run is on the manager already (one this replay did not start: a delete
  // re-attached at launch, an archive): that is not this purge failing, so it
  // is neither tried nor counted. The next replay tries it.
  if (bulkOperationManager.isRunning) return { landed, kept: [], busy: [...proved], error: null };
  let operation;
  try {
    operation = await _purgeInTurn(() => bulkOperationManager.start({ type: 'delete_everywhere',
      scope: { accountId, mailbox, spans: false, keys: hints.map(hint => hint.uid), targetHints: hints } }));
  } catch (error) {
    return { landed, kept: [...proved], error: String(error?.message || error) };
  }
  const byHint = new Map((operation?.outcomes || []).map(outcome => [originalTargetId(outcome.hint), outcome.target]));
  const kept = [];
  // Refused for good (the message changed, nothing to prove it by): no longer
  // owed, and its row comes back.
  const dropped = [];
  let error = null;
  for (const hint of hints) {
    const target = byHint.get(originalTargetId(hint));
    if (_purgeLanded(target)) landed.push(hint.uid);
    else if (target && !_purgeQueueable(target, hint)) dropped.push({ uid: hint.uid, error: target.lastError || 'errors.bulkIdentityUncertain' });
    else {
      kept.push(hint.uid);
      error = target?.lastError || error || 'errors.bulkWorkerUnavailable';
    }
  }
  return { landed, kept, dropped, error };
}

// Still owed after the quick tries: a target the daemon could not finish, or
// one it refused for want of proof (identity uncertain), which a resync or a
// later replay can still prove (purgeResync). Not a message the daemon saw had
// changed, one with no identity or Message-ID to prove it by, a skip, or one
// already gone: those are its answer.
const _purgeQueueable = (target, hint) => _purgeRetriable(target)
  || (!!target?.refused && !target.skipped && !target.alreadyGone
    && target.lastError !== 'errors.bulkIdentityChanged' && !!(hint?.nativeIdentity || hint?.messageId));

// What the quick tries send again: an unfinished target, and one refused only
// because a read or the keychain failed at that moment (a dropped connection,
// a throttling server). A refusal about the message itself is final.
const PASSING_REFUSALS = new Set(['errors.bulkOperationFailed', 'errors.keychainBusy']);
const _purgeGoesAgain = target => _purgeRetriable(target)
  || (!!target?.refused && !target.skipped && !target.alreadyGone && PASSING_REFUSALS.has(target.lastError));

// A target the daemon removed: deleted now, or by an earlier delete everywhere.
const _purgeLanded = target => !!target && (target.alreadyGone
  || (!target.refused && !target.skipped && !!target.proof && !_purgeRetriable(target)));

// A target the daemon tried and could not finish. Refused and skipped are its
// verdict; an already-deleted message is done.
function _purgeRetriable(target) {
  if (!target || target.alreadyGone || target.refused || target.skipped) return false;
  return !target.proof
    || (target.proof.kind === 'server' && target.server !== 'complete')
    || (target.proof.kind === 'local' && target.local !== 'complete');
}

// One result for every try: a retry ran only over what the tries before it
// counted as failed, so those come off the earlier count.
function _mergePurgeResult(before, next, retried) {
  if (!before) return next;
  const keptLocal = (before.keptLocal || 0) + (next.keptLocal || 0);
  return {
    deleted: (before.deleted || 0) + (next.deleted || 0),
    failed: Math.max(0, (before.failed || 0) - retried) + (next.failed || 0),
    queuedBackup: (before.queuedBackup || 0) + (next.queuedBackup || 0),
    needsResync: Math.max(before.needsResync || 0, next.needsResync || 0),
    ...(keptLocal ? { keptLocal } : {}),
  };
}


// The queues outlive the session; the tombstones that hide their rows do not.
// Every delete or purge still owed hides its rows again, so a restart never
// paints a message the user deleted while its server delete waits. Deletes are
// the daemon's queue (`delete_queue.list`), read when no journal snapshot is
// handed in (the launch, before the first list load); purges are the app's
// journal, and every replay hands in the entries it read.
const _hidesRows = (entry) => entry.op === 'delete' || entry.op === 'purge';
export async function hideQueuedDeletes(ops) {
  let journal = ops || [];
  if (!ops) {
    try {
      journal = await db.readOps();
    } catch (error) {
      console.warn('[deleteQueue] Could not read the journal:', error);
    }
  }
  const purges = (journal || []).filter(entry => entry.op === 'purge');
  let deletes = [];
  if (!ops) {
    try {
      deletes = await api.deleteQueueList();
    } catch (error) {
      console.warn('[deleteQueue] Could not read the delete queue:', error);
    }
  }
  const owed = deletes.flatMap(entry => (entry.uids || []).map(uid => _targetId({ ...entry, uid })));
  for (const id of owed) _owedIds.add(id);
  const ids = [...owed, ...purges.flatMap(entry => entry.uids.map(uid => _targetId({ ...entry, uid })))];
  const before = nativePurgeStore.getState().deleteTombstones;
  if (!ids.length || ids.every(id => before.has(id))) return;
  nativePurgeStore.setState({ deleteTombstones: new Set([...before, ...ids]) });
  nativePurgeStore.getState().updateSortedEmails?.();
}

// The reverse, for an entry the user gave up on (Settings › Unfinished server
// actions) or a purge a replay refused for good: the rows show again as
// whatever is left of them.
export async function showQueuedRows(entry, uids = entry.uids) {
  // A move hides its rows too, until it lands: cancelled or refused, they show again.
  if (!(_hidesRows(entry) || entry.op === 'move') || !uids?.length) return;
  const ids = new Set(uids.map(uid => _targetId({ ...entry, uid })));
  if (entry.op === 'delete') {
    for (const id of ids) {
      _owedIds.delete(id);
      _owedRows.delete(id);
    }
  }
  const before = nativePurgeStore.getState().deleteTombstones;
  if (![...ids].some(id => before.has(id))) return;
  nativePurgeStore.setState({ deleteTombstones: new Set([...before].filter(id => !ids.has(id))) });
  await reloadListInView();
}


// The bulk tool's delete from the server is one native batch with no per-row
// outcome, so it keeps the daemon's batching and its vault-only-folder skip.
// Its loaded rows leave the list at the click, and the range is journalled
// first like any server delete. A clean run clears the journal and lifts the
// tombstones (the daemon has already taken what it deleted out of the header
// cache). Anything else leaves the whole range owed: the run cannot say which
// uids landed, and the daemon's replay worker re-sending one that did is a
// no-op on the server.
// The one UIDVALIDITY the scope's hints (`hintsById`, by `_targetId`) give
// every uid of `entry`, or null when one has no hint, no generation, or they
// disagree. One lookup per uid: a bulk delete can span a 50k-row list.
function _hintedGeneration(hintsById, { accountId, mailbox, uids }) {
  let generation = null;
  for (const uid of uids) {
    const hint = hintsById.get(_targetId({ accountId, mailbox, uid }));
    const v = hint?.nativeIdentity?.uidValidity;
    if (!Number.isInteger(v) || v <= 0 || (generation !== null && v !== generation)) return null;
    generation = v;
  }
  return generation;
}

export async function bulkDeleteFromServer(scope) {
  const store = nativePurgeStore;
  const live = store.getState();
  const targets = scope.targetHints.map(({ accountId, mailbox, uid }) => ({ accountId, mailbox, uid }));
  const hintsById = new Map(scope.targetHints.map(hint => [_targetId(hint), hint]));
  const journal = groupBulkTargets(scope.keys, scope).groups
    .filter(g => !isLocalMailbox(live.localFolders, g.accountId, g.mailbox)
      && !isGraphAccount(live.accounts?.find(a => a.id === g.accountId)))
    .map(g => ({ op: 'delete', accountId: g.accountId, mailbox: g.mailbox, uids: g.uids }))
    // `mode`: the bulk tool's delete is permanent, so the daemon's replay of
    // what it leaves owed is too, whatever the folder (worker `replay_intent`).
    // `uidValidity`: the generation the rows were read in, so that replay is
    // sent only into it (`OpEntry::uid_validity`); none when unknown or mixed.
    .map(entry => {
      const generation = _hintedGeneration(hintsById, entry);
      return { ...entry, arg: { ..._queuedList(entry, live), mode: 'permanent', ...(generation ? { uidValidity: generation } : {}) } };
    });
  // The rows, and a view's hits, leave at the click; then the journal.
  _hideDeleted(store, targets, { keys: scope.keys });
  await pruneSearchResults(targets.map(target => ({ ...target, messageId: hintsById.get(_targetId(target))?.messageId })));
  // Each entry's id names it to its own clear (another purge can share its arg).
  const journalIds = await Promise.all(journal.map(entry => db.queueOp(entry)));
  let operation;
  let failure;
  try {
    operation = await _purgeInTurn(() => bulkOperationManager.start({ type: 'delete', scope, panel: scope.keys.length > 1 }));
  } catch (error) { failure = error; }
  const run = operation || bulkOperationManager.operation;
  const clean = !failure && run?.status === 'complete' && !run.errors;
  // A run with errors names what it did remove (`deleted`, from its own
  // durable row): those come off the queue and the entry keeps the rest, so
  // Settings shows which went and which did not. No such record, nothing is
  // taken as deleted.
  const removed = new Set((!failure && run?.deleted || [])
    .flatMap(g => g.uids.map(uid => _targetId({ ...g, uid }))));
  const owedIds = new Set();
  const message = String(failure?.message || failure || run?.lastError || 'errors.bulkWorkerUnavailable');
  await Promise.all(journal.map((entry, i) => {
    const landed = clean ? entry.uids : entry.uids.filter(uid => removed.has(_targetId({ ...entry, uid })));
    for (const uid of entry.uids) {
      if (landed.includes(uid)) continue;
      owedIds.add(_targetId({ ...entry, uid }));
      db.noteOpFailure({ ...entry, uid }, message);
    }
    return landed.length ? db.clearOps({ ...entry, id: journalIds[i], uids: landed }) : null;
  }));
  // Owed rows keep their tombstones; everything else shows again from the
  // reload, which paints what the server kept.
  const lift = new Set(targets.map(_targetId).filter(id => !owedIds.has(id)));
  store.setState({ deleteTombstones: new Set([...store.getState().deleteTombstones].filter(id => !lift.has(id))) });
  await store.getState().loadEmails();
  // A Graph row is in no journal, so nothing sends it again: what the server
  // kept is said here.
  const graph = targets.filter(target => isGraphAccount(live.accounts?.find(a => a.id === target.accountId)));
  if (failure && (graph.length || !journal.length)) throw failure;
  const kept = clean || run?.status === 'cancelled' ? 0
    : Math.min(graph.length, run?.deleted ? graph.filter(target => !removed.has(_targetId(target))).length : run?.errors || graph.length);
  if (kept) {
    const message = tr('bulk.result.keptDeleteFailed', { count: kept });
    store.setState({ error: message, errorType: 'warning', errorTypeFor: message });
  }
  return run;
}


// For the callers with no list toast of their own (the reader, the row menu, the
// selection bar): a purge that held rows back or was refused would otherwise look
// like a click that did nothing. The bulk manager reports its own result and
// calls purgeEverywhere directly.
export async function purgeEverywhereReporting(keys, opts) {
  const result = await purgeEverywhere(keys, opts);
  const message = formatPurgeEverywhereOutcome(result);
  if (message) {
    const { useMailStore } = await import('./boundStore');
    // `errorTypeFor` pins the warning tint to this exact message (utils/errorToast.js).
    useMailStore.setState({ error: message, errorType: 'warning', errorTypeFor: message });
  }
  return result;
}


// ── moveEmails workflow ──
//
// Takes SELECTION KEYS — what the checkbox writes and every bulk action reads
// back (selectionKey) — and moves each message out of ITS OWN folder. A bare
// uid names the view's folder; a full `account:folder:uid` names its own: a
// merged Sent copy in the INBOX list, a search hit from another folder, any
// row of a list spanning folders. The single-folder branch used to hand the
// keys straight to `imap_move_emails`, whose `uids` is a Vec<u32>:
//
//   invalid args `uids` for command `imap_move_emails`: invalid type: string
//   "e7ce0440-…:INBOX:34363", expected u32   (bson73, discussion #1)
//
// One move per (account, mailbox). A key that names no account, or no numeric
// uid, is skipped — the rest of the selection still moves. A guessed folder
// moves a different message under that uid, and refusing the whole batch over
// one unstamped row would strand a move that is not destroying anything.
//
// Resolves `{ moved: [{ account, accountId, from, to, srcUids, dstUids,
// messageIds, deferred? }] }` — one record per group that reached the server or
// was journalled for one, carrying the destination uids (COPYUID) an undo needs.
// `shownIn` is the folder a message was listed in when the server held it in
// another, `from`.
// `dstUids` is null when the server reported none; `deferred` marks a group the
// journal is still holding because the app is offline. Graph groups get no
// record: their move is addressed by a per-session id, not a uid.
// `skippedImport` counts import-range uids (local-only mbox imports no server
// holds), left where they are; `notMoved` counts messages whose move the
// server refused but the journal keeps, said once as "not moved yet".
//
// One folder failing does not undo the others: the groups that moved leave
// the list and get their undo, and only then is a failure nothing will finish
// (no journal entry, a Graph group) thrown.

export async function moveEmails(keys, targetMailbox) {
  const { useMailStore } = await import('./boundStore');
  const get = () => useMailStore.getState();

  if (_restoreInFlight || _restoredUids.size) keys = await _keysAfterUndo(get, keys);
  const state = get();
  const isUnified = spansMailboxes(state);
  const { activeAccountId, activeMailbox } = state;

  // The search hits too: a hit no list holds still has to give its Message-ID,
  // which is what an undo finds the moved copy by on a server with no UIDPLUS.
  const emailMap = indexRows(resolvePool(state), e => selectionKey(e, state));
  const groups = new Map();
  let skippedImport = 0;
  let gone = 0;
  for (const key of keys) {
    const ctx = _resolveKeyContext(key, state, emailMap, { require: false });
    if (!ctx) {
      console.warn('[moveEmails] skipped a row that names no account:', key);
      continue;
    }
    if (!ctx.account || typeof ctx.uid !== 'number') continue;
    // A vault-only folder is on no server, so nothing moves out of it or into
    // it: a server MOVE would name a mailbox the server does not have.
    if (isLocalMailbox(state.localFolders, ctx.accountId, ctx.mailbox)
      || isLocalMailbox(state.localFolders, ctx.accountId, targetMailbox)) {
      console.warn('[moveEmails] refused a move out of or into a local folder:', key);
      continue;
    }
    // An import-range uid: a local-only mbox import re-filed into a server
    // folder after a Graph to IMAP switch. No server holds it to move, and
    // Outlook answers BAD for the whole set it is in, so it stays where it is.
    if (!isGraphAccount(ctx.account) && isImportUid(ctx.uid)) {
      console.log('[moveEmails] %s/%s/%s is a local-only import: left where it is', ctx.accountId, ctx.mailbox, ctx.uid);
      skippedImport++;
      continue;
    }
    const gk = `${ctx.accountId}|${ctx.mailbox}`;
    if (!groups.has(gk)) groups.set(gk, { account: ctx.account, accountId: ctx.accountId, mailbox: ctx.mailbox, uids: [], rows: [], keys: [] });
    groups.get(gk).uids.push(ctx.uid);
    groups.get(gk).rows.push(ctx.emailObj);
    groups.get(gk).keys.push(key);
  }

  // Where each group came from and where it landed — the destination uids
  // (COPYUID) included, which is what an undo addresses the moved copy by.
  const records = [];
  // A move across a big selection is several round trips with nothing on
  // screen; same tally as saveEmailsLocally, painted into the same toast.
  // ponytail: progress advances per (account, folder) group; chunk the uid list here if a single-folder move ever needs a live bar.
  const tally = { total: [...groups.values()].reduce((n, g) => n + g.uids.length, 0), completed: 0, errors: 0 };
  const paintMove = (active) => useMailStore.setState({ moveProgress: { ...tally, active, folder: targetMailbox } });
  if (groups.size) paintMove(true);
  // The groups that moved (or were journalled offline): only their rows leave
  // the list and get an undo. A group that failed keeps its rows on screen.
  const doneGroups = [];
  // A failure nothing will finish (no journal entry behind it, a Graph group)
  // is thrown once the moved groups are settled; a journalled one is "not
  // moved yet", since replayOps keeps sending it.
  let thrown = null;
  let notYet = null;
  let notMoved = 0;
  for (const group of groups.values()) {
    const account = group.account;
    const record = (dstUids, extra, from = group) => ({
      account, accountId: group.accountId, from: group.mailbox, to: targetMailbox,
      srcUids: from.uids, dstUids, messageIds: from.rows.map(r => r?.messageId || null),
      ...extra,
    });
    let journalled = false;
    let journalId = null;
    try {
      if (isGraphAccount(account)) {
        // Journalled with the Graph ids it is addressed by (replayOps sends what
        // is still owed). Live it has no undo: no destination uid comes back.
        const moved = await _graphMoveGroup(state, account, group, targetMailbox, {
          online: useConnectivityStore.getState().online,
          onJournalled: () => { journalled = true; },
        });
        if (moved.deferred) {
          console.log(`[moveEmails] offline — ${group.mailbox} → ${targetMailbox} journalled, replayOps will finish it`);
          records.push(record(null, { deferred: true, journalId: moved.journalId, journalArg: moved.arg }));
        }
        if (moved.group.uids.length) doneGroups.push(moved.group);
        tally.completed += moved.group.uids.length;
        if (moved.failed.length) {
          tally.errors += moved.failed.length;
          notYet ??= moved.failed[0].error;
          notMoved += moved.failed.length;
        }
        paintMove(true);
        continue;
      }
      // Same ordering as every other mutation: the journal is written before the
      // round trip (the rows are about to leave the list, so a reload or a quit
      // in between must not lose the intent) and cleared only after it.
      journalId = await db.queueOp({ op: 'move', accountId: group.accountId, mailbox: group.mailbox, uids: group.uids, arg: { target: targetMailbox } });
      journalled = journalId != null;
      if (!useConnectivityStore.getState().online) {
        // Not written down, nothing will ever send it: the move did not happen.
        if (!journalled) throw new Error(tr('errors.daemonUnavailable'));
        console.log(`[moveEmails] offline — ${group.mailbox} → ${targetMailbox} journalled, replayOps will finish it`);
        records.push(record(null, { deferred: true, journalId }));
        doneGroups.push(group);
        tally.completed += group.uids.length;
        paintMove(true);
        continue;
      }
      const res = await api.moveEmails(account, group.uids, group.mailbox, targetMailbox, group.rows.map(r => r?.messageId || null));
      await db.clearOps({ id: journalId, op: 'move', accountId: group.accountId, mailbox: group.mailbox, uids: group.uids, arg: { target: targetMailbox } });
      // The server answers OK to moving a uid the folder does not hold, such as
      // archived mail filed elsewhere since. The daemon moves it from where it
      // is (`found`); one it could not place did not move, so its row stays.
      const missing = new Set(res?.missing || []);
      const found = new Map((res?.found || []).map(f => [f.uid, f]));
      const pick = (keep) => {
        const only = list => list.filter((_, i) => keep(group.uids[i]));
        return { ...group, uids: only(group.uids), rows: only(group.rows), keys: only(group.keys) };
      };
      const landed = pick(uid => !missing.has(uid));
      gone += missing.size;
      tally.total -= missing.size;
      if (landed.uids.length) {
        // Moved, so the uid a follow-up reminder pinned on it names nothing now.
        void dismissFollowUpsAt(landed.uids.map(uid => ({ accountId: group.accountId, mailbox: group.mailbox, uid }))).catch(() => {});
        // Null when the server reported no COPYUID (no UIDPLUS) — never a guess.
        const direct = pick(uid => !missing.has(uid) && !found.has(uid));
        if (direct.uids.length) records.push(record(Array.isArray(res?.newUids) ? res.newUids : null, null, direct));
        // An undo returns a found one to the folder it was in, not the one shown.
        // One that was in the target all along has nothing to undo.
        for (const from of new Set([...found.values()].map(f => f.from))) {
          if (from === targetMailbox) continue;
          const here = pick(uid => found.get(uid)?.from === from);
          const dst = here.uids.map(uid => found.get(uid).newUid);
          records.push(record(dst.every(Boolean) ? dst : null, { from, shownIn: group.mailbox }, here));
        }
        doneGroups.push(landed);
        tally.completed += landed.uids.length;
      }
      paintMove(true);
    } catch (e) {
      console.error(`[moveEmails] ${group.accountId}/${group.mailbox} → ${targetMailbox} failed${journalled ? ', left in the journal' : ''}:`, e);
      tally.errors += group.uids.length;
      if (journalled) {
        notYet ??= e;
        notMoved += group.uids.length;
      } else {
        thrown ??= e;
      }
    }
  }
  // The dropdown reports a thrown failure inline; a toast left mid-move would
  // claim a run that is not happening and has no way to be dismissed.
  // The undo banner already names a successful move. Keep the completion
  // toast for operations without undo (including Graph) and partial failures.
  if (thrown || !tally.total || (records.length && !tally.errors)) useMailStore.setState({ moveProgress: null });
  else if (groups.size) paintMove(false);

  if (doneGroups.length) {
    // Rows of the groups that moved only. A key nothing could place named no
    // folder, a group whose move failed, an import-range uid: nothing moved for
    // those: taking its row off the list (or its tick off the selection)
    // would show the user a move that did not happen. Clearing only the keys
    // this move resolved — not the whole selectedEmailIds set — means a single
    // row-menu move leaves an unrelated bulk selection intact.
    const keySet = new Set(doneGroups.flatMap(g => g.keys));
    const filteredEmails = get().emails.filter(e => !keySet.has(selectionKey(e, state)));
    const newTotal = Math.max(0, (get().totalEmails || 0) - (get().emails.length - filteredEmails.length));
    // The uid each moved message had is retired: the destination gave it another.
    // A Sent fill's pages, read before the move, would put it back in the mirror.
    const retired = doneGroups.flatMap(g => g.uids.map(uid => _targetId({ accountId: g.accountId, mailbox: g.mailbox, uid })));
    const updates = {
      emails: filteredEmails,
      sentEmails: get().sentEmails.filter(e => !keySet.has(selectionKey(e, state))),
      deleteTombstones: new Set([...get().deleteTombstones, ...retired]),
      totalEmails: newTotal,
      // Live, not the snapshot: the per-group network loop above is awaited, and
      // a row ticked across it is the user's, not this move's to drop.
      selectedEmailIds: new Set([...get().selectedEmailIds].filter(k => !keySet.has(k))),
      selectedEmailSnapshots: retainSelectionSnapshots(get().selectedEmailSnapshots, [...get().selectedEmailIds].filter(k => !keySet.has(k))),
    };

    if (selectionStillNames(get, { keys: keySet })) {
      updates.selectedEmailId = null;
      updates.selectedEmail = null;
      updates.selectedEmailSource = null;
      updates.selectedThread = null;
    }
    // Its unread messages leave the INBOX badge with it.
    const movedOut = get().emails.filter(e => keySet.has(selectionKey(e, state)));
    _shiftUnread(movedOut.map(row => ({ ...rowIdentity(row, get()), row })).filter(e => e.accountId), -1);
    useMailStore.setState(updates);
    // Drop the moved rows now — loadEmails() below is a server round-trip, and
    // until it returns the list still renders what was moved away.
    get().updateSortedEmails();

    // A hit moved out of the results list stays gone: the results are not
    // `emails`, and loadEmails() reloads the folder, not the search.
    await pruneSearchResults(doneGroups.flatMap(group => group.uids.map((uid, i) => ({
      accountId: group.accountId,
      mailbox: group.mailbox,
      uid,
      messageId: group.rows?.[i]?.messageId ?? null,
    }))));

    const { invalidateRestoreDescriptors: _invalidateRestore } = await import('../cacheManager');
    // Only the view's own folder can name removed uids — the sidecar is per
    // (account, mailbox), and a merged copy's uid belongs to another one.
    //
    // And no write at all when the list spans folders: `filteredEmails` then
    // holds rows from every folder in the scope, while `activeMailbox` is the
    // branch ROOT — a real folder ('INBOX' on bson73's INBOX-prefixed server,
    // discussion #1), unlike the literal 'UNIFIED'. Writing the branch list and
    // its total into that folder's cache is what the next single-folder load
    // paints cache-first: mail that was moved away still in the inbox.
    //
    // The prune and the count only: the cache holds the remaining rows already,
    // and re-sending the list serialised the whole mailbox for every move.
    const own = doneGroups.find(g => g.accountId === activeAccountId && g.mailbox === activeMailbox);
    if (!isUnified) {
      await db.saveEmailHeaders(activeAccountId, activeMailbox, [], newTotal,
        own ? { removedUids: own.uids } : undefined);
    }
    // Every other folder a moved row came from (a merged Sent row, a folder of
    // All inboxes) loses just those uids from its own cache: a removal names the
    // folder it is filed under, so it cannot reach the branch root's.
    for (const g of doneGroups) {
      if (isUnified || g !== own) await db.saveEmailHeaders(g.accountId, g.mailbox, [], null, { removedUids: g.uids });
    }

    _invalidateRestore(activeAccountId);

    reloadListInView();
  }

  // Graph groups produce no record — no replayable uid, no COPYUID — so a
  // Graph-only move leaves the previous slot alone rather than offering an
  // undo it could not perform.
  if (records.length) {
    get().setUndo({
      labelKey: 'undo.moved',
      labelParams: {
        count: records.reduce((n, r) => n + r.srcUids.length, 0),
        folder: mailboxLabel(targetMailbox.split(/[./]/).pop()),
      },
      run: () => _undoMove(records),
    });
  }

  if (thrown) throw thrown;
  if (notYet) {
    const why = String(tErr(notYet)).trim().replace(/[.。]+$/u, '');
    const message = tr('list.moveNotYet', { reason: why });
    useMailStore.setState({ error: message, errorType: 'warning', errorTypeFor: message });
  } else if (skippedImport) {
    const message = tr('list.moveSkippedImported', { count: skippedImport });
    useMailStore.setState({ error: message, errorType: 'warning', errorTypeFor: message });
  } else if (gone) {
    const message = tr('list.moveNotInFolder', { count: gone });
    useMailStore.setState({ error: message, errorType: 'warning', errorTypeFor: message });
    if (!doneGroups.length) reloadListInView();
  }

  return { moved: records, skippedImport, notMoved };
}

// Move the messages back. The destination uids came with COPYUID; without
// UIDPLUS they are found by Message-ID in the destination folder.
// A record's source uids are live again: the message never left, or came back
// under the same uid.
function _liftTombstones(useMailStore, { accountId, from, srcUids }) {
  const lift = new Set(srcUids.map(uid => _targetId({ accountId, mailbox: from, uid })));
  useMailStore.setState(s => ({ deleteTombstones: new Set([...s.deleteTombstones].filter(id => !lift.has(id))) }));
}

async function _undoMove(records) {
  const { useMailStore } = await import('./boundStore');
  let left = 0;
  let missed = null;
  // A throw on the second record must still repaint what the first one moved.
  try {
    for (const r of records) {
      // Never sent: forgetting the journal entry IS the undo. The rows come back
      // through the reload below — they were only hidden locally.
      if (r.deferred) {
        await db.clearOps({ id: r.journalId, op: 'move', accountId: r.accountId, mailbox: r.from, uids: r.srcUids, arg: r.journalArg ?? { target: r.to } });
        // The message never left: its uid is live again.
        _liftTombstones(useMailStore, r);
        continue;
      }
      const dst = r.dstUids ?? await _resolveDestinationUids(r.account, r.to, r.messageIds);
      left += Math.max(0, r.srcUids.length - dst.length);
      if (!dst.length) { missed = r.to; continue; }
      // The saved copy of one that was listed elsewhere goes back to that listing.
      const res = r.shownIn && dst.length === r.srcUids.length
        ? await api.moveEmails(r.account, dst, r.to, r.from, undefined, { mailbox: r.shownIn, uids: r.srcUids })
        : await api.moveEmails(r.account, dst, r.to, r.from);
      left += res?.missing?.length || 0;
      // A JMAP message keeps its id, so its uid, through a move: it is back
      // under the uid the move retired.
      // So is the vault's copy of a message that was in another folder.
      if (isJmapAccount(r.account) || r.shownIn) _liftTombstones(useMailStore, { ...r, from: r.shownIn ?? r.from });
    }
  } finally {
    await reloadListInView();
  }
  // Bare: runUndo already says "Undo failed: {{err}}" around whatever this
  // throws, and saying it twice reads as a bug.
  if (missed && left === records.reduce((n, r) => n + r.srcUids.length, 0)) throw new Error(missed);
  await _reportNotPutBack(left);
}

// What a server with no UIDPLUS never told us: which uids the copies got. The
// Message-ID is the only handle left, and only the hit in the destination
// folder is this move's — the same id can sit in Sent or in the source.
// ponytail: one SEARCH per message, serial; batch per destination folder if a
// no-UIDPLUS server ever hosts a big move.
async function _resolveDestinationUids(account, mailbox, messageIds) {
  const uids = [];
  for (const mid of messageIds) {
    if (!mid) continue;
    const probe = await api.findMessageId(account, mid, { stopOnFirst: false });
    for (const loc of probe?.found || []) if (loc.mailbox === mailbox) uids.push(loc.uid);
  }
  return uids;
}

// One (account, mailbox) of a move on a Graph account: every uid must resolve
// to a Graph message id, and the target must be a folder Graph knows (both
// thrown before anything is journalled). Then journalled like an IMAP move,
// with the ids and the target folder id the replay addresses it by. Offline it
// is `deferred`; live one call moves the whole group and its reply splits it:
// `group` is what moved (or was gone already, an earlier move having landed)
// and is cleared from the journal by the entry's id, `failed` stays journalled.
async function _graphMoveGroup(state, account, group, targetMailbox, { online = true, onJournalled } = {}) {
  const { accountId, mailbox, uids, rows, keys } = group;
  const messageIds = await Promise.all(uids.map((uid, i) => resolveGraphMessageId(
    accountId, mailbox, uid, { row: rows[i], account },
  )));
  if (messageIds.some(id => !id)) {
    throw new Error(tr('errors.noGraphIdMove'));
  }
  // The group's own account: a unified view or a search moves another account's mail.
  // Imported here: quickActionFacts reaches snooze, which imports this module.
  const { savedMailboxes } = await import('../../utils/quickActionFacts');
  const targetFolder = savedMailboxes(state, accountId).find(m => m.path === targetMailbox || m.name === targetMailbox);
  if (!targetFolder || !targetFolder._graphFolderId) {
    throw new Error(tr('errors.moveTargetNotFound', { folder: targetMailbox }));
  }
  const targetFolderId = targetFolder._graphFolderId;
  const ids = Object.fromEntries(uids.map((uid, i) => [uid, messageIds[i]]));
  const arg = { target: targetMailbox, graph: true, ids, targetFolderId };
  const entry = { op: 'move', accountId, mailbox, uids, arg };
  const journalId = await db.queueOp(entry);
  if (journalId != null) onJournalled?.();
  else if (!online) throw new Error(tr('errors.daemonUnavailable'));
  if (!online) return { deferred: true, journalId, arg, group, failed: [] };

  const res = await api.graphMoveEmails(account, messageIds, targetFolderId, { uids, sourceMailbox: mailbox, targetMailbox });
  // A reply with no per-message lists (an older daemon) moved everything or threw.
  const failedById = new Map((Array.isArray(res?.failed) ? res.failed : []).map(f => [f.messageId, f.error]));
  const answered = Array.isArray(res?.done) || Array.isArray(res?.gone)
    ? new Set([...(res.done || []), ...(res.gone || [])])
    : null;
  const leaves = (i) => (answered ? answered.has(messageIds[i]) : !failedById.has(messageIds[i]));
  const moved = { ...group, uids: [], rows: [], keys: [] };
  const failed = [];
  uids.forEach((uid, i) => {
    if (leaves(i)) {
      moved.uids.push(uid);
      moved.rows.push(rows[i]);
      moved.keys.push(keys[i]);
    } else {
      failed.push({ uid, error: failedById.get(messageIds[i]) || 'errors.flagNotConfirmed' });
    }
  });
  if (moved.uids.length) await db.clearOps({ id: journalId, ...entry, uids: moved.uids });
  return { group: moved, failed, journalId, arg };
}
