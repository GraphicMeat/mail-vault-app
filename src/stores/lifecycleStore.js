import { create } from 'zustand';
import { lifecycleSync, lifecycleMarkSeen, lifecycleDismiss, lifecycleResetTips } from '../services/api';
import { useSettingsStore } from './settingsStore';
import { showsFollowUps } from './followUpStore';
import { IS_APPSTORE_BUILD } from '../utils/buildFlags';
import { TIPS, TIPS_READY, tipForRow } from '../data/tips.js';

/**
 * In-app lifecycle messages: short notes from MailVault about Premium, pinned
 * above the inbox, and the daily tips, drawn in the inbox list among the mail
 * at the time each came (LifecycleListRows); both open in the reader. The daemon
 * decides what is due and keeps what was delivered (`lifecycle.sync`,
 * src-core/src/lifecycle_mail.rs); this store holds the rows it answers and
 * which one is open. Nothing here is mail: a row is never one of the list's own
 * rows (a tip is drawn in a row's slot, not as a row), so no list action can
 * reach it (see FollowUpPinnedRows for the same reason). A tip stays until its
 * own Delete (`dismiss`).
 */

// Every kind the daemon delivers, as catalog keys. An unknown kind (a newer
// daemon) has no entry and is not shown, never rendered as a raw key.
const KEYS = {
  'trial-ending': { subjectKey: 'lifecycle.trialEnding.subject', bodyKey: 'lifecycle.trialEnding.body', ctaKey: 'lifecycle.trialEnding.cta' },
  'checkout-left': { subjectKey: 'lifecycle.checkoutLeft.subject', bodyKey: 'lifecycle.checkoutLeft.body', ctaKey: 'lifecycle.checkoutLeft.cta' },
  'plan-ended': { subjectKey: 'lifecycle.planEnded.subject', bodyKey: 'lifecycle.planEnded.body', ctaKey: 'lifecycle.planEnded.cta' },
  // `vision`: the note sells what Premium is for in illustrated scenes
  // (LifecycleMessageView), then shows what stays free.
  'free-nudge': {
    subjectKey: 'lifecycle.freeNudge.subject', bodyKey: 'lifecycle.freeNudge.body',
    outroKey: 'lifecycle.freeNudge.outro', ctaKey: 'lifecycle.freeNudge.cta', vision: true,
  },
};

export function lifecycleKeys(kind) {
  return KEYS[kind] || null;
}

/** A row's subject (catalog key): a tip's title, else its kind's subject; null for a row this app cannot show. */
export function lifecycleSubjectKey(row) {
  if (row?.kind === 'tip') return tipForRow(row)?.titleKey ?? null;
  return lifecycleKeys(row?.kind)?.subjectKey ?? null;
}

/**
 * The facts the daemon decides on, and nothing else of the settings. Two
 * switches: billing notes (never in the App Store build, which sells through
 * the store) and tips (on until stopped or the quiz is done).
 */
export function lifecycleState(settings) {
  const p = settings.billingProfile;
  return {
    billingNotes: settings.lifecycleMessages !== false && !IS_APPSTORE_BUILD,
    tips: settings.tipMessages !== false && !settings.tipsDone,
    tipsStartedAt: settings.tipsStartedAt ?? null,
    tipsReady: TIPS_READY,
    onboardingComplete: !!settings.onboardingComplete,
    lifecycleCheckoutAt: settings.lifecycleCheckoutAt ?? null,
    // Signed in to billing: a boolean, never the address.
    signedIn: !!settings.billingEmail,
    billingProfile: p
      ? { premiumAccess: p.premiumAccess, hasSubscription: p.hasSubscription, status: p.status, currentPeriodEnd: p.currentPeriodEnd }
      : null,
  };
}

/** Whether a row's channel is on in `state` (lifecycleState): tips by the tip switch, the rest by billing notes. */
const shownBy = (state) => (row) => (row.kind === 'tip' ? state.tips : state.billingNotes);

/** The rows pinned in a view: an account's INBOX or All inboxes, nothing else. */
export function lifecycleInView(view, rows) {
  return showsFollowUps(view) ? rows : [];
}

let inflight = null;
let inflightKey = null;
let queued = false;

export const useLifecycleStore = create((set, get) => ({
  rows: [],
  openId: null,
  lastSyncAt: 0,
  // The tips quiz (TipsQuiz), opened from any tip's footer.
  quizOpen: false,
  // A tip shown as a read-only preview in the reader (its number), opened from a tip's
  // "Tomorrow" line or Settings > Help's lessons. App state only: nothing is delivered or
  // marked read, and it never reaches the daemon. It shows over an open tip; Back leaves it.
  peek: null,

  /**
   * Ask the daemon what is due and show what it answers. One request at a
   * time; a call whose settings differ from the request in flight runs once
   * more after it, so a billing change never goes unasked.
   */
  sync() {
    const facts = lifecycleState(useSettingsStore.getState());
    // A switched-off channel's rows leave at once, before the daemon answers.
    const kept = get().rows.filter(shownBy(facts));
    if (kept.length !== get().rows.length) {
      set({ rows: kept, openId: kept.some((r) => r.id === get().openId) ? get().openId : null });
    }
    if (!facts.billingNotes && !facts.tips) {
      set({ rows: [], openId: null });
      return Promise.resolve();
    }
    if (inflight) {
      if (JSON.stringify(facts) !== inflightKey) queued = true;
      return inflight;
    }
    const run = async () => {
      for (;;) {
        const state = lifecycleState(useSettingsStore.getState());
        inflightKey = JSON.stringify(state);
        queued = false;
        set({ lastSyncAt: Date.now() });
        // A switch can go off while the daemon answers (Stop, the quiz's
        // Finish): what lands is checked against the switches as they are now.
        const show = (rows) => {
          const shown = rows.filter(shownBy(lifecycleState(useSettingsStore.getState())));
          if (shown.length === get().rows.length && shown.every((r, i) => r === get().rows[i])) return;
          set({ rows: shown, openId: shown.some((r) => r.id === get().openId) ? get().openId : null });
        };
        try {
          const res = await lifecycleSync(state);
          show(Array.isArray(res?.rows) ? res.rows : []);
        } catch {
          show(get().rows); // no daemon: keep what is shown, less a channel switched off since
        }
        if (!queued) return;
      }
    };
    inflight = run().finally(() => { inflight = null; inflightKey = null; });
    return inflight;
  },

  /** Show a message in the reader. Reading it is recorded, once. */
  open(id) {
    const row = get().rows.find((r) => r.id === id);
    if (!row) return;
    set({ openId: id, rows: row.seen ? get().rows : get().rows.map((r) => (r.id === id ? { ...r, seen: true } : r)) });
    if (!row.seen) lifecycleMarkSeen(id).catch(() => {});
  },

  close() {
    if (get().openId || get().peek != null) set({ openId: null, peek: null });
  },

  /** Show tip `n` as a read-only preview in the reader, delivered or not. */
  peekTip(n) {
    if (Number.isInteger(n) && n >= 1 && n <= TIPS.length) set({ peek: n });
  },

  /** Leave the preview: the tip it was opened from (if any) shows again. */
  closePeek() {
    if (get().peek != null) set({ peek: null });
  },

  /**
   * "Start the lessons again" (Settings > Help): the daily tips start over, tip 1 tomorrow and then
   * one a day. The daemon forgets the tips it delivered (`lifecycle.reset_tips`); the tips switch
   * goes on with a new start. The settings the tips changed stay as they are.
   */
  async restartTips() {
    useSettingsStore.setState({ tipsStartedAt: Date.now(), tipMessages: true, tipsDone: false });
    try { await lifecycleResetTips(); } catch { /* no daemon: the next sync after it is back starts over */ }
    set({ rows: get().rows.filter((r) => r.kind !== 'tip'), openId: get().rows.some((r) => r.id === get().openId && r.kind === 'tip') ? null : get().openId, peek: null });
    return get().sync();
  },

  openQuiz() { set({ quizOpen: true }); },
  closeQuiz() { set({ quizOpen: false }); },

  /** "Stop these tips": the switch goes off and the tip rows leave now. */
  stopTips() {
    useSettingsStore.getState().setTipMessages(false);
    return get().sync();
  },

  dismiss(id) {
    set({ rows: get().rows.filter((r) => r.id !== id), openId: get().openId === id ? null : get().openId });
    lifecycleDismiss(id).catch(() => {});
  },
}));
