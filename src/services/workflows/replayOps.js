// ── replayOps — finish the server ops a previous session never sent ──

import * as db from '../db';
import * as api from '../api';
import { isGraphAccount } from '../graphConfig';
import { resolveGraphMessageId } from '../cacheManager';
import { isImportUid } from '../../utils/importUid';
import { replayPurge, replayArchive, _setFlagOnServer, hideQueuedDeletes, showQueuedRows, onDeleteQueueLanded, onDeleteQueueChanged, onDeleteQueueStatus } from './messageMutations';
import { remindOfUnfinished } from './pendingActionsReminder';
import { useConnectivityStore } from '../../stores/connectivityStore';
import { UNDO_TOAST_MS } from '../../stores/slices/undoSlice';

/**
 * Relay to the Rust log as well as the console.
 *
 * This runs before any UI exists and reports on work the user cannot see, so a
 * console-only line is invisible in exactly the situations worth diagnosing —
 * a packaged build, or a headless runner where the webview console goes nowhere.
 */
const log = (...args) => {
  const msg = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  console.log(msg);
  window.__TAURI__?.core?.invoke?.('log_from_frontend', { message: msg }).catch(() => {});
};

/**
 * Re-issue every server mutation the user confirmed but that never reached the
 * server, then forget it.
 *
 * Not deletes: the daemon owns those end to end (src-daemon/src/delete_queue.rs
 * journals, sends, retries and replays them, with or without a window), so a
 * delete entry in the journal is skipped here, never sent, cleared or hidden.
 * The exception is a Graph account's delete (`arg.graph`), which the daemon's
 * queue does not take: the app journals it (messageMutations
 * `_sendGraphDeletes`) and sends it again from here. Flags, moves (Graph ones
 * with `arg.graph` too), purges and archives are replayed from here.
 *
 * The journal is written before the optimistic update and cleared after the
 * last round-trip (see messageMutations), so anything still in it belongs to a
 * session that died mid-op — a reload, a quit, a crash — or to a stretch with
 * no link. Those messages are unchanged on the server while the user watched
 * their rows move, vanish or change colour, so finishing the job is the only
 * outcome that matches what they were shown.
 *
 * Entries are cleared only when the op LANDS. A failure keeps its entry: the
 * row it belongs to is already gone from the list, so dropping the entry left
 * the server holding a message the app had shown as deleted with nothing
 * anywhere to finish the job — a dead pooled socket was enough to lose a
 * confirmed delete. A journal that never drains is the cost, and Settings ›
 * Background Daemon is where a user cancels an entry that has been failing for
 * too long. The reason is kept in memory (db.noteOpFailure) for that list.
 *
 * ponytail: unbounded retry, capped only by the user. An attempt counter in
 * the entry (src-core/src/op_journal.rs) is the upgrade path if launches ever
 * spend real time on ops that will never land.
 *
 * The keep-on-failure rule is applied to every op kind here, deliberately —
 * a replay cannot tell which live path wrote an entry. The live paths agree
 * with it (messageMutations): a refused delete keeps its row evicted and its
 * entry queued; a refused flag (a message opened, a hand mark, a star) leaves
 * the row as painted and its entry queued; a refused move throws with its
 * entry queued, the rows never having left the list. So a replay sees an
 * entry both from a session that died before the round trip and from a live
 * write the server refused.
 */
export async function replayOps({ reason = 'launch' } = {}) {
  const { useMailStore } = await import('./boundStore');
  const finish = (result) => {
    // Park the outcome in the store. It is the only trace this leaves: the work
    // happens before any UI exists, and on a packaged build the console goes
    // nowhere. Something has to be able to answer "did the last launch finish
    // what the one before it started".
    useMailStore.setState({ opReplay: { ...result, at: Date.now() } });
    return result;
  };

  // The journal table is shared with the daemon's delete queue: its entries
  // are the daemon's to send, so this replay never sees them.
  const ops = (await db.readOps()).filter((entry) => entry.op !== 'delete' || entry.arg?.graph);
  if (!ops.length) return finish({ attempted: 0, done: 0, failed: 0, kept: 0, errors: [] });
  // Rows owed a purge stay hidden, whichever session queued them.
  await hideQueuedDeletes(ops);

  // Withdraw the undo offer before sending anything.
  //
  // A move made offline is undone by forgetting its journal entry — that is
  // the whole undo, because nothing was ever sent. Once this replay has read
  // the journal into memory, the entry WILL be sent, so a clearOps arriving
  // after this line undoes nothing: the messages move, the rows come back for
  // one repaint, and the next sync takes them away again. Taking the offer
  // down means the undo either ran before the replay started or is no longer
  // on the table.
  useMailStore.getState().clearUndo?.();

  log(
    `[replayOps] ${ops.length} unfinished op(s) from a previous session (${reason}):`,
    ops.map((o) => `${o.op} ${o.accountId}/${o.mailbox} ${o.uids.join(',')}`),
  );

  // Wait for credentials before touching a server.
  //
  // Accounts land in the store as soon as they are read, but their passwords
  // arrive with the keychain, which is a separate async load behind an OS
  // permission prompt. Replaying against the store's first snapshot failed
  // every op with "Password missing" — and then cleared the journal, turning a
  // recoverable delay into permanent data loss. The timeout is a backstop for a
  // keychain that never resolves (a denied prompt): leaving the journal
  // untouched is the right outcome there, not hanging forever.
  db.startKeychainLoad();
  await Promise.race([
    new Promise((resolve) => db.onKeychainReady(() => resolve())),
    new Promise((resolve) => setTimeout(resolve, 30_000)),
  ]);

  // Read accounts from the db rather than the store: this runs at launch, and
  // the store's copy is whatever had loaded by the time the effect fired.
  let accounts = [];
  try {
    accounts = await db.getAccounts();
  } catch (e) {
    log('[replayOps] could not load accounts, keeping everything queued:', String(e?.message || e));
    return finish({ attempted: 0, done: 0, failed: 0, kept: ops.length, errors: [] });
  }

  let attempted = 0;
  let ok = 0;
  let failed = 0;
  let kept = 0;
  const errors = [];

  for (const entry of ops) {
    const { id, op, accountId, mailbox, uids, arg } = entry;
    if (!op || !accountId || !mailbox || !uids?.length) continue;

    const account = accounts.find((a) => a.id === accountId);
    const graph = !!account && isGraphAccount(account);
    // Account removed since, or a Graph op nothing here can replay: stop
    // carrying it. A Graph flag, delete or move the live path journalled
    // (`arg.graph`) is replayed, by the Graph ids it carries.
    if (!account || (graph && op !== 'archive' && !(GRAPH_REPLAYED.has(op) && arg?.graph))
      || (!graph && op === 'delete')) {
      await db.clearOps({ id, op, accountId, mailbox, uids, arg });
      await showQueuedRows(entry);
      continue;
    }

    if (graph && (op === 'delete' || op === 'move')) {
      const r = await _replayGraphEntry(account, entry);
      attempted += r.attempted;
      ok += r.landed.length;
      failed += r.failed.length;
      kept += r.failed.length;
      errors.push(...r.errors);
      continue;
    }

    if (op === 'archive') {
      attempted += uids.length;
      const { done, owed, error } = await replayArchive(account, entry);
      ok += done.length;
      failed += owed.length;
      kept += owed.length;
      // No id: pressed twice, it is queued twice, and one archive answers both.
      if (done.length) await db.clearOps({ op, accountId, mailbox, uids: done, arg });
      for (const uid of owed) db.noteOpFailure({ op, accountId, mailbox, uid }, error);
      if (owed.length) errors.push(`archive ${mailbox}/${owed.join(',')}: ${error}`);
      continue;
    }

    // Delete everywhere: one native run for the whole entry, with the proof
    // each message was captured with. Only what landed is cleared.
    if (op === 'purge') {
      attempted += uids.length;
      const { landed, kept: owed, dropped = [], error } = await replayPurge(entry);
      ok += landed.length;
      failed += owed.length + dropped.length;
      kept += owed.length;
      for (const uid of owed) db.noteOpFailure({ op, accountId, mailbox, uid }, error);
      if (owed.length) errors.push(`purge ${mailbox}/${owed.join(',')}: ${error}`);
      if (landed.length) await db.clearOps({ id, op, accountId, mailbox, uids: landed, arg });
      // Refused for good: off the queue and back in the list, its reason kept
      // (after the clear, which drops reasons) for the entry's message list.
      if (dropped.length) {
        const uidsDropped = dropped.map((d) => d.uid);
        await db.clearOps({ id, op, accountId, mailbox, uids: uidsDropped, arg });
        for (const d of dropped) db.noteOpFailure({ op, accountId, mailbox, uid: d.uid }, d.error);
        errors.push(`purge ${mailbox}/${uidsDropped.join(',')}: refused`);
        await showQueuedRows(entry, uidsDropped);
      }
      const s = useMailStore.getState();
      if (landed.length && s.activeAccountId === accountId && s.activeMailbox === mailbox) s.loadEmails?.();
      continue;
    }

    // The daemon sends the account's token, refreshed when due.
    const fresh = account;

    // `answered` is "dealt with, one way or another" — cleared from the journal.
    // A credentials failure is not an answer, so those uids stay.
    // `removed` is the narrower set that is no longer in this mailbox.
    const answered = [];
    const removed = [];
    let owed = uids;
    // An import-range uid is a local-only mbox import re-filed into a server
    // folder after a Graph to IMAP switch: no server holds it, and Outlook
    // answers BAD for it. Answered here, nothing sent, or it is retried forever.
    if (!graph && (op === 'flag' || op === 'move')) {
      const local = uids.filter(isImportUid);
      if (local.length) {
        log(`[replayOps] ${op} ${mailbox}: ${local.length} import-range uid(s) no server holds, dropped:`, local.join(','));
        answered.push(...local);
        owed = uids.filter((uid) => !isImportUid(uid));
      }
    }
    // A flag entry of many uids (the live path journals a bulk mark as one) is
    // one batch round trip, not one per message.
    if (!graph && op === 'flag' && owed.length > 1) {
      attempted += owed.length;
      try {
        const res = await api.updateEmailFlagsBatch(fresh, owed, arg?.flags, arg?.action, mailbox);
        if (res && res.success === false) throw new Error(res.error || 'flag batch refused');
        // `done` and `skipped` (import-range, never sent) are answered, as on
        // the live path; a uid in neither did not land and stays owed.
        const said = Array.isArray(res?.done) ? new Set([...res.done, ...(res.skipped || [])].map(Number)) : null;
        const landed = said ? owed.filter((uid) => said.has(Number(uid))) : owed;
        const missed = said ? owed.filter((uid) => !said.has(Number(uid))) : [];
        ok += landed.length;
        answered.push(...landed);
        if (missed.length) {
          const message = 'errors.flagNotConfirmed';
          failed += missed.length;
          kept += missed.length;
          errors.push(`${op} ${mailbox}/${missed.join(',')}: not confirmed`);
          log(`[replayOps] ${account.email} ${op} ${mailbox} uids ${missed.join(',')} not confirmed by the server`);
          for (const uid of missed) db.noteOpFailure({ op, accountId, mailbox, uid }, message);
        }
      } catch (e) {
        const message = String(e?.message || e);
        failed += owed.length;
        kept += owed.length;
        errors.push(`${op} ${mailbox}/${owed.join(',')}: ${message}`);
        log(`[replayOps] ${account.email} ${op} ${mailbox} uids ${owed.join(',')} failed:`, message);
        for (const uid of owed) db.noteOpFailure({ op, accountId, mailbox, uid }, message);
      }
      owed = [];
    }
    for (const uid of owed) {
      attempted++;
      try {
        if (op === 'flag' && graph) {
          await _setFlagOnServer(fresh, accountId, mailbox, uid, arg?.flags || [], arg?.action);
        } else if (op === 'flag') {
          await api.updateEmailFlags(fresh, uid, arg?.flags, arg?.action, mailbox);
        } else if (op === 'move') {
          await api.moveEmails(fresh, [uid], mailbox, arg?.target);
          removed.push(uid);
        } else {
          // Written by a newer build, or corrupt. Nothing here can apply it and
          // nothing later will either, so drop it rather than carry it forever.
          log(`[replayOps] unknown op ${op} — dropping`);
          answered.push(uid);
          continue;
        }
        ok++;
        answered.push(uid);
      } catch (e) {
        const message = String(e?.message || e);
        // As for a Graph delete or move: no id for a day, and it names nothing.
        if (e?.noGraphId && Date.now() - (Number(entry.at) || 0) >= GRAPH_NO_ID_GRACE_MS) {
          log(`[replayOps] Graph ${op} ${mailbox} uid ${uid}: no Graph id, dropped`);
          answered.push(uid);
          continue;
        }
        failed++;
        errors.push(`${op} ${mailbox}/${uid}: ${message}`);
        log(`[replayOps] ${account.email} ${op} ${mailbox} uid ${uid} failed:`, message);
        // Kept, whatever the reason: see the header. A credentials problem is
        // simply the case where not even the next launch should read anything
        // into the failure.
        db.noteOpFailure({ op, accountId, mailbox, uid }, message);
        kept++;
      }
    }
    if (answered.length) await db.clearOps({ id, op, accountId, mailbox, uids: answered, arg });

    if (removed.length) {
      // Prune the header sidecar too, or the row comes straight back.
      //
      // The session that died never got to its own prune, and the cache is what
      // the list paints from on the next visit — so without this the message is
      // gone from the mailbox and still on screen. Empty emails + null total:
      // this writes no headers and leaves the stored count alone, it only drops
      // the uids (same shape the delete workflows use when the view has moved).
      await db.saveEmailHeaders(accountId, mailbox, [], null, { removedUids: removed });
    }
    // If that mailbox is what the user is looking at right now, reload it — the
    // rows on screen were painted before the op landed. A flag changes no uid,
    // so it prunes nothing, but the row still paints the old read/starred state.
    if (removed.length || (op === 'flag' && answered.length)) {
      const s = useMailStore.getState();
      if (s.activeAccountId === accountId && s.activeMailbox === mailbox) {
        s.loadEmails?.();
      }
    }
  }

  log(`[replayOps] finished ${attempted} unfinished op(s): ${ok} ok, ${failed} failed, ${kept} still queued`);
  // A replay the user started from that Settings list answers there.
  if (reason !== 'manual') await remindOfUnfinished(kept);
  return finish({ attempted, done: ok, failed, kept, errors });
}

// The Graph ops the live paths journal with `arg.graph`.
const GRAPH_REPLAYED = new Set(['flag', 'delete', 'move']);
const GRAPH_CHUNK = 200;
// How long a uid whose Graph id cannot be found stays owed before it is dropped.
const GRAPH_NO_ID_GRACE_MS = 24 * 60 * 60_000;

/**
 * One journalled Graph delete or move, sent again: one call per entry (a
 * delete in chunks), each uid addressed by the id journalled with it, else
 * the id map's. A uid with no id anywhere names nothing Graph can act on, so
 * it is answered (dropped, its row shown) rather than retried forever. Done
 * (and, for a move, gone: an earlier move landed) is answered, pruned from the
 * header cache and cleared by the entry's id; a failure keeps its uid.
 */
async function _replayGraphEntry(account, entry) {
  const { useMailStore } = await import('./boundStore');
  const { id, op, accountId, mailbox, uids, arg } = entry;
  const out = { attempted: 0, landed: [], failed: [], errors: [] };
  const ids = new Map();
  const noId = [];
  for (const uid of uids) {
    let graphId = arg?.ids?.[uid] || null;
    if (!graphId) {
      try {
        graphId = await resolveGraphMessageId(accountId, mailbox, uid, { account });
      } catch (e) {
        log(`[replayOps] ${op} ${mailbox} uid ${uid}: Graph id lookup failed:`, String(e?.message || e));
      }
    }
    if (graphId) ids.set(uid, graphId);
    else noId.push(uid);
  }
  const fail = (uid, message) => {
    out.failed.push(uid);
    db.noteOpFailure({ op, accountId, mailbox, uid }, message);
  };
  // An empty lookup is no proof the message is gone: the id map's relist
  // swallows its own failure and cools down between tries. A young entry
  // keeps such a uid owed; past GRAPH_NO_ID_GRACE_MS it is dropped.
  if (noId.length && Date.now() - (Number(entry.at) || 0) < GRAPH_NO_ID_GRACE_MS) {
    log(`[replayOps] Graph ${op} ${mailbox}: ${noId.length} uid(s) with no Graph id yet, kept:`, noId.join(','));
    for (const uid of noId.splice(0)) fail(uid, op === 'delete' ? 'errors.noGraphIdDelete' : 'errors.noGraphIdMove');
  }
  if (noId.length) log(`[replayOps] Graph ${op} ${mailbox}: ${noId.length} uid(s) with no Graph id, dropped:`, noId.join(','));
  const owed = uids.filter((uid) => ids.has(uid));
  out.attempted = owed.length;
  if (owed.length && op === 'delete') {
    for (let i = 0; i < owed.length; i += GRAPH_CHUNK) {
      const chunk = owed.slice(i, i + GRAPH_CHUNK);
      try {
        const res = await api.graphDeleteMessages(account, { accountId, mailbox, items: chunk.map((uid) => ({ uid, messageId: ids.get(uid) })) });
        const done = new Set((res?.done || []).map(Number));
        const why = new Map((res?.failed || []).map((f) => [Number(f.uid), f.error]));
        for (const uid of chunk) {
          if (done.has(Number(uid))) out.landed.push(uid);
          else fail(uid, String(why.get(Number(uid)) || 'errors.flagNotConfirmed'));
        }
      } catch (e) {
        for (const uid of chunk) fail(uid, String(e?.message || e));
      }
    }
  } else if (owed.length) {
    try {
      const res = await api.graphMoveEmails(account, owed.map((uid) => ids.get(uid)), arg?.targetFolderId,
        { uids: owed, sourceMailbox: mailbox, targetMailbox: arg?.target });
      const answered = new Set([...(res?.done || []), ...(res?.gone || [])]);
      const why = new Map((res?.failed || []).map((f) => [f.messageId, f.error]));
      for (const uid of owed) {
        if (answered.has(ids.get(uid))) out.landed.push(uid);
        else fail(uid, String(why.get(ids.get(uid)) || 'errors.flagNotConfirmed'));
      }
    } catch (e) {
      for (const uid of owed) fail(uid, String(e?.message || e));
    }
  }
  if (out.failed.length) {
    const message = `Graph ${op} ${mailbox}/${out.failed.join(',')}: not done`;
    out.errors.push(message);
    log(`[replayOps] ${account.email} ${message}`);
  }
  const answered = [...noId, ...out.landed];
  if (answered.length) await db.clearOps({ id, op, accountId, mailbox, uids: answered, arg });
  if (noId.length) await showQueuedRows(entry, noId);
  if (out.landed.length) {
    // Gone from the folder: the header cache must not paint it again.
    await db.saveEmailHeaders(accountId, mailbox, [], null, { removedUids: out.landed });
    const s = useMailStore.getState();
    if (s.activeAccountId === accountId && s.activeMailbox === mailbox) s.loadEmails?.();
  }
  return out;
}

// How often an online session re-attempts whatever is still owed.
const RETRY_INTERVAL_MS = 5 * 60_000;

/**
 * May the periodic tick replay right now? Exported because the interval it
 * guards lives for the life of the process, which no test can hold still.
 */
export async function shouldRetryNow() {
  if (!useConnectivityStore.getState().online) return false;
  const { useMailStore } = await import('./boundStore');
  const { undo } = useMailStore.getState();
  return !undo || Date.now() - undo.at >= UNDO_TOAST_MS;
}

let _wired = false;

/**
 * Replay when the link comes back.
 *
 * Ops queued while offline are the whole point of the journal being ordered:
 * waiting for the next launch to apply them means the server disagrees with
 * what the user was shown for as long as the app stays open. Idempotent, so the
 * scheduler can call it on every mount.
 *
 * The 2 s debounce is for a link that flaps on the way up (Wi-Fi rejoining, a
 * captive portal settling), and the single-flight guard is for a flap that
 * outlasts it — a second replay racing the first would re-issue ops the first
 * has already sent but not yet cleared.
 */
export function wireReplayOnReconnect() {
  if (_wired) return;
  _wired = true;
  void wireDeleteQueueEvents();
  let was = useConnectivityStore.getState().online;
  let timer = null;
  let running = false;
  const run = async (reason) => {
    if (running) return;
    running = true;
    try {
      await replayOps({ reason });
    } catch (e) {
      log(`[replayOps] ${reason} replay failed:`, String(e?.message || e));
    } finally {
      running = false;
    }
  };
  useConnectivityStore.subscribe((s) => {
    const now = s.online;
    if (now && !was && !running) {
      clearTimeout(timer);
      timer = setTimeout(() => run('online'), 2000);
    }
    was = now;
  });
  // A failure now keeps its entry, so "the link came back" is no longer the
  // only thing that can unstick one: a provider that refused a delete for a
  // minute would otherwise hold it until the next launch, with the row already
  // gone from the list. Cheap — the journal is empty in the normal case, and
  // replayOps returns on the first read.
  //
  // Never over a live undo offer. A replay that reads a non-empty journal
  // withdraws the offer (see the clearUndo call above), and a permanently
  // stuck entry — the case this whole feature exists to surface — makes the
  // journal permanently non-empty. Without this guard the tick would take down
  // the user's undo toast every five minutes for reasons that have nothing to
  // do with the delete they just made. Skipping the tick is the right half to
  // give up: the entry is already stuck, five more minutes costs nothing.
  // Live means the toast, not the slot: the slot holds until the next action,
  // so gating on it stopped the tick for the rest of the session after the
  // first delete, and an op a flaky link refused was never sent.
  setInterval(async () => { if (await shouldRetryNow()) run('retry'); }, RETRY_INTERVAL_MS);
}

let _queueWired = false;

/**
 * Follow the daemon's delete queue: `delete-queue-landed` lifts the rows'
 * tombstones and offers the undo, `delete-queue-changed` re-reads what is
 * owed (a delete the replay worker dropped shows again), and
 * `delete-queue-status` (after each background pass) may raise the daily
 * reminder. A restarted helper or a lagging event stream may have dropped
 * events, so both re-read the queue, and so does wiring itself (the launch
 * sync). The app renders; the daemon decides (messageMutations has the
 * handlers). Wired with the reconnect replay, once per window.
 */
export async function wireDeleteQueueEvents() {
  if (_queueWired) return;
  _queueWired = true;
  const quietly = (name, run) => (event) => {
    Promise.resolve().then(() => run(event?.payload)).catch((e) => log(`[deleteQueue] ${name} failed:`, String(e?.message || e)));
  };
  try {
    const { listen } = await import('@tauri-apps/api/event');
    await Promise.all([
      listen('delete-queue-landed', quietly('landed', onDeleteQueueLanded)),
      listen('delete-queue-changed', quietly('changed', () => onDeleteQueueChanged())),
      listen('delete-queue-status', quietly('status', onDeleteQueueStatus)),
      listen('daemon-reconnected', quietly('reconnected', () => onDeleteQueueChanged())),
      listen('daemon-events-lagged', quietly('lagged', () => onDeleteQueueChanged())),
    ]);
    quietly('launch sync', () => onDeleteQueueChanged())();
  } catch (e) {
    // No desktop shell (the web build, a test): there is no daemon to follow.
    log('[deleteQueue] not following the delete queue:', String(e?.message || e));
  }
}
