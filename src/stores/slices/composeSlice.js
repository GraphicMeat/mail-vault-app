// ── composeSlice — undo-send + outbox (sending/error) tracking ──
//
// Two stages:
//  1. `pendingSends` — every send still inside its undo (delay) window, oldest
//     first, each with its own timer. `pendingSend` is the newest of them:
//     the one UndoSendToast shows and its Undo cancels.
//  2. `outboxItems` — list of sends that passed the undo window and are either
//     in-flight, succeeded (ephemeral), or errored (sticky until retry/dismiss).
//     Rendered as bubbles so the compose flow reuses the same UI surface the
//     minimized compose window uses.
//
// On send error the outbox entry is retained with status='error' and the
// message so the user can open the bubble, retry, or dismiss (which restores
// the compose window with the original draft). A send the daemon says may
// have gone out (`mayHaveSent`) is kept as status='uncertain' instead: never
// resent on its own, only by the user's Retry, or dropped by Discard.

import { useSettingsStore } from '../settingsStore';
import { t } from '../../i18n/index.js';

let _outboxSeq = 0;
// The waits before a send the network stopped is tried again, then it shows as an error.
const RETRY_WAITS_MS = [5_000, 15_000, 30_000];
let _pendingSeq = 0;

// An undone message must not go out: while the daemon does not answer, its copy
// (due a minute after the undo window) is asked for again.
async function takeBackLater(sendFn) {
  for (let i = 0; i < 60; i++) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    if (await sendFn.release().then(() => true, () => false)) return;
  }
}

export const createComposeSlice = (set, get) => ({
  // ── Undo-send stage ──
  pendingSends: [],   // [{ id, composeState, timeoutId, timestamp, delay, sendFn }]
  pendingSend: null,  // pendingSends.at(-1), or null

  // ── Outbox stage ──
  // [{ id, composeState, sendFn, status: 'sending'|'sent'|'error'|'uncertain', error, startedAt }]
  outboxItems: [],

  queueSend: (composeState, sendFn, overrideDelay = null) => {
    const { sendDelay, undoSendEnabled, undoSendDelay } = useSettingsStore.getState();
    const delay = overrideDelay ?? sendDelay ?? (undoSendEnabled ? undoSendDelay : 0);
    if (delay === 0) {
      get()._startOutbox(composeState, sendFn);
      return;
    }
    // The daemon keeps a copy too, for a quit inside the window; Undo takes it back first.
    sendFn.hold?.(delay);
    const takeBack = sendFn.release && (async () => {
      const ours = await sendFn.release().catch(err => {
        console.warn('[compose] undo: the daemon still holds the send, asking again:', err);
        void takeBackLater(sendFn);
        return true;
      });
      return ours ? composeState : null;
    });
    get().holdSend({ composeState, delay, sendFn, takeBack, onDue: () => get()._startOutbox(composeState, sendFn) });
  },

  /// Offers Undo for `delay` seconds, then runs `onDue`. Each timer is for the entry it was made
  /// for: a second send queued inside the first one's window used to replace a single slot, and
  /// the first timer then sent the second email while the first never went. `takeBack`: for a
  /// message already handed over (the phone's outbox, or the daemon's copy); it resolves to what Undo reopens, or null.
  holdSend: ({ composeState, delay, onDue, ...entry }) => {
    _pendingSeq += 1;
    const id = _pendingSeq;
    const timeoutId = setTimeout(() => {
      if (!get().pendingSends.some(p => p.id === id)) return;
      get()._dropPending(id);
      onDue?.();
    }, delay * 1000);
    const pendingSend = { ...entry, id, composeState, timeoutId, timestamp: Date.now(), delay };
    set(s => ({ pendingSends: [...s.pendingSends, pendingSend], pendingSend }));
  },

  _dropPending: (id) => set(s => {
    const pendingSends = s.pendingSends.filter(p => p.id !== id);
    return { pendingSends, pendingSend: pendingSends.at(-1) ?? null };
  }),

  // Cancels one pending send (the newest by default) and returns its compose
  // state for Undo to reopen (a promise of it for one with `takeBack`); the others keep counting down.
  cancelPendingSend: (id = get().pendingSend?.id) => {
    const pending = get().pendingSends.find(p => p.id === id);
    if (!pending) return null;
    clearTimeout(pending.timeoutId);
    get()._dropPending(id);
    return pending.takeBack ? pending.takeBack() : pending.composeState;
  },

  // IDs of outbox items the user has cancelled; used to suppress sendFn resolution
  // (Tauri invoke is not abortable — the SMTP send may still complete server-side
  // if it was already in flight, but the UI bubble is removed immediately).
  _cancelledOutboxIds: new Set(),

  _startOutbox: (composeState, sendFn) => {
    _outboxSeq += 1;
    const id = _outboxSeq;
    const item = {
      id,
      composeState,
      sendFn,
      status: 'sending',
      error: null,
      startedAt: Date.now(),
    };
    set(s => ({ outboxItems: [...s.outboxItems, item] }));
    get()._runOutbox(id);
  },

  _runOutbox: async (id, tries = 0) => {
    const item = get().outboxItems.find(i => i.id === id);
    if (!item) return;
    try {
      await item.sendFn();
      if (get()._cancelledOutboxIds.has(id)) {
        get()._cancelledOutboxIds.delete(id);
        return;
      }
      // Flash 'sent' briefly, then remove.
      set(s => ({
        outboxItems: s.outboxItems.map(i => i.id === id ? { ...i, status: 'sent' } : i),
      }));
      setTimeout(() => {
        set(s => ({ outboxItems: s.outboxItems.filter(i => i.id !== id) }));
      }, 1800);
    } catch (err) {
      if (get()._cancelledOutboxIds.has(id)) {
        get()._cancelledOutboxIds.delete(id);
        return;
      }
      // The network stopped it before it left: still sending, tried again in a moment.
      if (err?.retry === true && tries < RETRY_WAITS_MS.length) {
        setTimeout(() => get()._runOutbox(id, tries + 1), RETRY_WAITS_MS[tries]);
        return;
      }
      const msg = (err && (err.message || err.toString())) || t('scheduled.row.failedGeneric');
      // The daemon's `mayHaveSent`: the server may have the message, so the
      // bubble never resends on its own (Retry or Discard is the user's call).
      const status = err?.mayHaveSent === true ? 'uncertain' : 'error';
      set(s => ({
        outboxItems: s.outboxItems.map(i => i.id === id ? { ...i, status, error: msg } : i),
      }));
    }
  },

  retryOutbox: (id) => {
    const item = get().outboxItems.find(i => i.id === id);
    if (!item) return;
    set(s => ({
      outboxItems: s.outboxItems.map(i => i.id === id ? { ...i, status: 'sending', error: null, startedAt: Date.now() } : i),
    }));
    get()._runOutbox(id);
  },

  cancelOutbox: (id) => {
    const item = get().outboxItems.find(i => i.id === id);
    if (!item) return;
    if (item.status === 'sending') get()._cancelledOutboxIds.add(id);
    set(s => ({ outboxItems: s.outboxItems.filter(i => i.id !== id) }));
  },

  dismissOutbox: (id) => {
    set(s => ({ outboxItems: s.outboxItems.filter(i => i.id !== id) }));
  },
});
