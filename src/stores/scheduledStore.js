import { create } from 'zustand';
import { daemonCall } from '../services/daemonClient';
import { zonedTimeToEpoch, wallClockAt, resolveSuggestedTz } from '../utils/scheduledTime';
import { listenTo } from '../services/listenTo.js';

// A send still inside its undo window is also queued with the daemon, due a little after the
// window ends: MailVault quit or crashed meanwhile, it still goes out. While this app runs it
// takes the row back and sends the message itself. `held`: the rows of this run, never listed.
const HELD_MARGIN_MS = 60_000;
const held = new Set();
// Row id -> the draft that message was written as, to remove once the daemon has sent it.
const KEPT_DRAFTS = 'mailvault-held-sends';
function keptDrafts(change) {
  try {
    const all = JSON.parse(localStorage.getItem(KEPT_DRAFTS) || '{}');
    if (change) { change(all); localStorage.setItem(KEPT_DRAFTS, JSON.stringify(all)); }
    return all;
  } catch { return {}; }
}
async function cleanSentDrafts(rows) {
  const drafts = keptDrafts();
  for (const [id, draft] of Object.entries(drafts)) {
    if (held.has(id)) continue;
    const status = rows.find(r => r.id === id)?.status;
    if (status === 'sent') {
      const { cleanupDraftFor } = await import('../services/localDrafts');
      if (!await cleanupDraftFor(draft).then(() => true, () => false)) continue;
    } else if (status !== 'cancelled') continue;
    keptDrafts(all => { delete all[id]; });
  }
}

// Rows from `scheduled.*` (src-daemon/src/handlers/scheduled.rs). Modeled on
// tagStore.js: one flat list, refetched on mount, patched in place from the
// `scheduled-send` daemon event and from this store's own RPC replies.
/// Rows still waiting on the worker or on the user: `queued`, `failed`, and
/// `uncertain` (may have gone out; only the user's Retry or Discard ends it).
/// The Sidebar's Scheduled badge.
const PENDING = new Set(['queued', 'failed', 'uncertain']);
export function scheduledPendingCount(rows) {
  return (rows || []).filter(r => PENDING.has(r.status)).length;
}

export const useScheduledStore = create((set, get) => ({
  rows: [],

  loadRows: async () => {
    const answer = await daemonCall('scheduled.list', {});
    const rows = Array.isArray(answer) ? answer : [];
    set({ rows: rows.filter(r => !held.has(r.id)) });
    void cleanSentDrafts(rows);
    return get().rows;
  },

  /// `{id, status}` off the `scheduled-send` event. The event carries no
  /// other field, so this only ever patches status — a row whose attempts/
  /// lastError changed too is caught up by the next `loadRows()`, not by this.
  applyEvent: (payload) => {
    if (!payload?.id) return;
    set(state => ({
      rows: state.rows.map(r => (r.id === payload.id ? { ...r, status: payload.status } : r)),
    }));
    if (payload.status === 'sent' && !held.has(payload.id)) void cleanSentDrafts(get().rows);
  },

  /// Queue a send that waits `delay` seconds in its undo window; answers its row's id.
  /// The wall clock is UTC, which has no hour that comes twice.
  hold: async (fields, delay, draft) => {
    const localTime = wallClockAt(Date.now() + delay * 1000 + HELD_MARGIN_MS + 59_999, 'UTC');
    const row = await daemonCall('scheduled.create', { ...fields, localTime, tz: 'UTC', fireAt: zonedTimeToEpoch(localTime, 'UTC') });
    held.add(row.id);
    if (draft?._draftId) keptDrafts(all => { all[row.id] = draft; });
    return row.id;
  },

  /// Take a held send back from the daemon. False: it is already sending it, or has.
  release: async (id) => {
    const taken = await daemonCall('scheduled.cancel', { id }).then(() => true, (err) => {
      if (String(err?.message || err).includes('E_SCHEDULED_NOT_EDITABLE')) return false;
      throw err;
    });
    held.delete(id);
    if (taken) keptDrafts(all => { delete all[id]; });
    else get().loadRows().catch(() => {});
    return taken;
  },

  create: async ({ accountId, account, email, localTime, tz, fireAt, sentMailbox, remindDays, ownAddresses }) => {
    const row = await daemonCall('scheduled.create', { accountId, account, email, localTime, tz, fireAt, sentMailbox, remindDays, ownAddresses });
    set(state => ({ rows: [...state.rows.filter(r => r.id !== row.id), row] }));
    return row;
  },

  /// Date/tz only — never touches the frozen .eml. Editing the content goes
  /// through `replace` below.
  reschedule: async (id, { localTime, tz, fireAt }) => {
    const row = await daemonCall('scheduled.update', { id, localTime, tz, fireAt });
    set(state => ({ rows: state.rows.map(r => (r.id === id ? row : r)) }));
    return row;
  },

  /// Save an edited scheduled email over its row: same id, new frozen .eml,
  /// envelope and time (composeSend.js's scheduleCompose). The daemon refuses
  /// with `E_SCHEDULED_NOT_EDITABLE` once the row is being sent, was sent or
  /// was cancelled, and then nothing here changes.
  replace: async (id, { account, email, sentMailbox, localTime, tz, fireAt, remindDays, ownAddresses }) => {
    const row = await daemonCall('scheduled.update', { id, account, email, sentMailbox, localTime, tz, fireAt, remindDays, ownAddresses });
    set(state => ({ rows: state.rows.map(r => (r.id === id ? row : r)) }));
    return row;
  },

  /// The RPC answers `null` whether it cancelled the row or found nothing —
  /// so this trusts its own optimistic write, not the reply.
  cancel: async (id) => {
    await daemonCall('scheduled.cancel', { id });
    set(state => ({ rows: state.rows.map(r => (r.id === id ? { ...r, status: 'cancelled' } : r)) }));
  },

  /// Also what "Retry" on a failed row calls — `scheduled.send_now` accepts
  /// both `queued` and `failed`, and a retry is not a different operation.
  sendNow: async (id) => {
    const row = await daemonCall('scheduled.send_now', { id });
    set(state => ({ rows: state.rows.map(r => (r.id === id ? row : r)) }));
    return row;
  },

  /// The zone to preselect for `address` (resolveSuggestedTz's shape), or
  /// null. A suggestion is a nicety: any failure is just no suggestion, never
  /// an error in the user's way.
  suggestTz: async (address) => {
    try {
      const facts = await daemonCall('scheduled.suggest_tz', { address });
      return resolveSuggestedTz(facts || {}, { localTz: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } catch {
      return null;
    }
  },

  /// Push a corrected `fireAt` for every `queued` row whose stored cache no
  /// longer matches what its own localTime+tz means (a DST rule moved between
  /// scheduling and now). One row failing to push must not stop the rest, and
  /// the whole pass must not be routine background noise the worker wakes for
  /// on an unrelated schedule change, hence the `=== ` skip below.
  recomputeFireAt: async () => {
    const queued = get().rows.filter(r => r.status === 'queued');
    for (const row of queued) {
      const correct = zonedTimeToEpoch(row.localTime, row.tz);
      if (correct === row.fireAt) continue;
      try {
        await get().reschedule(row.id, { localTime: row.localTime, tz: row.tz, fireAt: correct });
      } catch {
        // Retried on the next launch/focus recompute — see initScheduledSend.
      }
    }
  },
}));


let _initialized = false;

/// Called once at app launch (see App.jsx): loads the queue, recomputes every
/// queued row's fireAt, and subscribes to live status updates.
///
/// ponytail: there is no browser/OS event for "the host timezone changed" —
/// this instead recomputes whenever the tab regains focus, which covers the
/// case that actually matters (a laptop closed in one timezone and opened in
/// another) without polling a clock.
export function initScheduledSend() {
  if (_initialized) return;
  _initialized = true;

  useScheduledStore.getState().loadRows()
    .then(() => useScheduledStore.getState().recomputeFireAt())
    .catch(() => {});

  listenTo('scheduled-send', (payload) => useScheduledStore.getState().applyEvent(payload));

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        useScheduledStore.getState().recomputeFireAt().catch(() => {});
      }
    });
  }
}
