import { create } from 'zustand';
import { lifecycleSync, lifecycleMarkSeen, lifecycleDismiss, lifecycleResetTips, lifecycleDeliverTip } from '../services/api';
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

/**
 * A row's subject (catalog key): the lessons' thread is "MailVault onboarding", a tip its title,
 * else its kind's subject; null for a row this app cannot show.
 */
export function lifecycleSubjectKey(row) {
  if (row?.kind === 'tip') return row.threadIds ? 'tips.thread.subject' : tipForRow(row)?.titleKey ?? null;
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

/**
 * Whether a row's channel is on in `state` (lifecycleState): tips by the tip switch (a lesson picked
 * in Settings whatever it is), the rest by billing notes.
 */
const shownBy = (state) => (row) => (row.kind === 'tip' ? state.tips || !!row.picked : state.billingNotes);

/** The account on top of the sidebar's list (its order, hidden ones left out), or null. */
export function topAccountId(accounts, settings = useSettingsStore.getState()) {
  const ordered = settings.getOrderedAccounts ? settings.getOrderedAccounts(accounts || []) : (accounts || []);
  return ordered.find((a) => !settings.hiddenAccounts?.[a.id])?.id ?? null;
}

/**
 * The rows shown in a view. The notes from MailVault are mail in one inbox, the account on top of
 * the list (`view.topAccountId`), so they show where that inbox's mail shows: its INBOX, All
 * inboxes, and an account group's inbox only when the group holds that account
 * (`view.unifiedGroup` against `view.topGroup`). Nothing else.
 */
export function lifecycleInView(view, rows) {
  if (!showsFollowUps(view)) return [];
  if (view.activeMailbox === 'UNIFIED') return view.unifiedGroup == null || view.unifiedGroup === view.topGroup ? rows : [];
  return view.activeAccountId && view.activeAccountId === view.topAccountId ? rows : [];
}

/**
 * Every way out of an open lesson goes through here: closing the reader, opening another row,
 * an email or a thread (bindStoreActions), the quiz. `action` runs now, unless the lesson in the
 * reader has tabs none of which was tried, and it was never asked before (`lessonLeaveAsked`):
 * then it waits on "Leave this lesson?" (LessonLeaveDialog), asked this once ever, and the tab
 * bar is called out. Returns what `action` returns, or undefined while it waits. Never asked for a
 * preview (its tabs are inert), the quiz, or a lesson without tabs.
 */
export function leaveLesson(action) {
  const s = useLifecycleStore.getState();
  const watched = s.lessonTabs;
  const asks = !!watched && !watched.switched && s.openId === watched.id && s.peek == null && !s.quizOpen
    && !useSettingsStore.getState().lessonLeaveAsked;
  if (!asks) return action();
  useSettingsStore.getState().setLessonLeaveAsked(true);
  useLifecycleStore.setState({ leaveAsk: action, tabsCalled: true });
  return undefined;
}

let inflight = null;
let inflightKey = null;
let queued = false;

export const useLifecycleStore = create((set, get) => ({
  rows: [],
  openId: null,
  lastSyncAt: 0,
  // The quiz ("Set it all up", TipsQuiz), shown in the reader as a note of its own, opened from any
  // tip's footer or Settings > Help > Lessons. It shows over whatever was open: closing it (Done)
  // goes back there; the reader's close puts both away. It is drawn from this flag alone, so
  // Finish, which ends the tips and takes the tip rows (and the open one) away, keeps it on screen.
  quizOpen: false,
  // The lesson with tabs open in the reader (TipMessageView, `{ id, switched }`): whether a tab was
  // switched in it since it opened. Leaving it untried asks once (`leaveLesson`): `leaveAsk` is the
  // way out that waits on the answer (LessonLeaveDialog), and `tabsCalled` calls out its tab bar
  // from the question on, until a tab is switched.
  lessonTabs: null,
  leaveAsk: null,
  tabsCalled: false,
  // A tip shown as a read-only preview in the reader (its number), opened from a lesson's
  // reminder link, or in place of a lesson the daemon could not deliver (`pickTip`). App state only: nothing is delivered or
  // marked read, and it never reaches the daemon. It shows over an open tip; Back leaves it.
  peek: null,
  // "Stop these tips" was asked (LessonStopDialog): stop, every lesson now, or keep one a day.
  stopAsk: false,
  // The lessons' thread ("MailVault onboarding") unfolded in the inbox list, its lessons drawn
  // under it as a mail thread's replies are (LifecycleListRow). Opening a lesson unfolds it.
  tipsUnfolded: false,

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

  /**
   * Lesson `n` picked in Settings > Help > Lessons, or by a lesson's "Tomorrow" link: it arrives now in the lessons' thread (the
   * daemon's `lifecycle.deliver_tip`, kept and listed even with the lessons stopped) and opens in
   * the reader, live, in place of the open email. With no daemon it shows as its preview.
   */
  async pickTip(n) {
    if (!tipForRow({ kind: 'tip', id: `tip:${n}` })) return;
    // A sync in flight would land after the lesson and could take it away again.
    if (inflight) await inflight.catch(() => {});
    let res;
    try {
      res = await lifecycleDeliverTip(n, lifecycleState(useSettingsStore.getState()));
    } catch {
      res = null;
    }
    const rows = Array.isArray(res?.rows) ? res.rows.filter(shownBy(lifecycleState(useSettingsStore.getState()))) : null;
    if (!res?.id || !rows?.some((r) => r.id === res.id)) { get().peekTip(n); return; }
    set({ rows, peek: null });
    // Loaded late: mailStore reaches for `window` as it loads, and this store loads without one too.
    const { useMailStore } = await import('./mailStore');
    useMailStore.setState({ selectedEmailId: null, selectedEmail: null, selectedEmailSource: null, selectedThread: null });
    get().open(res.id);
  },

  /** Show a message in the reader. Reading it is recorded, once. */
  open(id) {
    const row = get().rows.find((r) => r.id === id);
    if (!row) return;
    set({ openId: id, quizOpen: false, peek: null, ...(row.kind === 'tip' ? { tipsUnfolded: true } : null), rows: row.seen ? get().rows : get().rows.map((r) => (r.id === id ? { ...r, seen: true } : r)) });
    if (!row.seen) lifecycleMarkSeen(id).catch(() => {});
  },

  /** The lessons' thread's chevron: fold or unfold its lessons in the list. */
  toggleTips() { set({ tipsUnfolded: !get().tipsUnfolded }); },

  /** Mark as read on a row (the lessons' thread: every lesson in it), without opening it. */
  markSeen(ids) {
    const unseen = get().rows.filter((r) => ids.includes(r.id) && !r.seen).map((r) => r.id);
    if (!unseen.length) return;
    set({ rows: get().rows.map((r) => (unseen.includes(r.id) ? { ...r, seen: true } : r)) });
    unseen.forEach((id) => lifecycleMarkSeen(id).catch(() => {}));
  },

  close() {
    if (get().openId || get().peek != null || get().quizOpen) set({ openId: null, peek: null, quizOpen: false });
  },

  /** Show tip `n` as a read-only preview in the reader, delivered or not. */
  peekTip(n) {
    if (Number.isInteger(n) && n >= 1 && n <= TIPS.length) set({ peek: n, quizOpen: false });
  },

  /** Leave the preview: the tip it was opened from (if any) shows again. */
  closePeek() {
    if (get().peek != null) set({ peek: null });
  },

  /**
   * "Start the lessons again" (Settings > Help): the daily tips start over, tip 1 now (the sync
   * below delivers it) and then one a day. The daemon forgets the tips it delivered
   * (`lifecycle.reset_tips`); the tips switch goes on with a start backdated a day, since tip n is
   * due n days after the start. The settings the tips changed stay as they are. The daemon forgets
   * first: the new start is relayed to the main window (from the Settings window), which resyncs on
   * it and must find lesson 1, not the tips from before.
   */
  async restartTips() {
    try { await lifecycleResetTips(); } catch { /* no daemon: the next sync after it is back starts over */ }
    useSettingsStore.setState({ tipsStartedAt: Date.now() - 24 * 60 * 60 * 1000, tipMessages: true, tipsDone: false });
    set({ rows: get().rows.filter((r) => r.kind !== 'tip'), openId: get().rows.some((r) => r.id === get().openId && r.kind === 'tip') ? null : get().openId, peek: null });
    return get().sync();
  },

  openQuiz() { set({ quizOpen: true, peek: null }); },
  closeQuiz() { set({ quizOpen: false }); },

  /** A lesson with tabs (`id`, its row) is open in the reader; none of its tabs is tried yet. */
  watchLessonTabs(id) { set({ lessonTabs: { id, switched: false }, tabsCalled: false }); },
  /** It left the reader: nothing is asked for it any more. */
  unwatchLessonTabs(id) {
    if (get().lessonTabs?.id === id) set({ lessonTabs: null, leaveAsk: null, tabsCalled: false });
  },
  /** A tab was switched in the open lesson: leaving it never asks. */
  noteLessonTab() {
    const watched = get().lessonTabs;
    if (watched && !watched.switched) set({ lessonTabs: { ...watched, switched: true }, tabsCalled: false });
  },
  /** The answer to "Leave this lesson?": 'leave' takes the way out that waited, 'stay' drops it. */
  answerLeave(choice) {
    const pending = get().leaveAsk;
    set({ leaveAsk: null });
    if (choice === 'leave' && pending) pending();
  },

  /** "Stop these tips": first ask (LessonStopDialog), the answer goes to `answerStop`. */
  askStop() { set({ stopAsk: true }); },

  /** The answer to "Stop the daily lessons?": 'stop', 'all' (every lesson now) or 'keep' (nothing). */
  answerStop(choice) {
    set({ stopAsk: false });
    if (choice === 'stop') return get().stopTips();
    if (choice === 'all') return get().deliverAllTips();
    return Promise.resolve();
  },

  /**
   * "Send me all the lessons now": every ready lesson not in the thread yet arrives now, in order,
   * each through the daemon's `lifecycle.deliver_tip` (as a lesson picked in Settings), so the
   * daily delivery has nothing left to send. What is open stays open.
   */
  async deliverAllTips() {
    if (inflight) await inflight.catch(() => {});
    const have = new Set(get().rows.filter((r) => r.kind === 'tip').map((r) => r.id));
    let rows = null;
    for (let n = 1; n <= TIPS_READY; n += 1) {
      if (have.has(`tip:${n}`)) continue;
      try {
        const res = await lifecycleDeliverTip(n, lifecycleState(useSettingsStore.getState()));
        if (Array.isArray(res?.rows)) rows = res.rows;
      } catch { break; }
    }
    if (!rows) return;
    const shown = rows.filter(shownBy(lifecycleState(useSettingsStore.getState())));
    set({ rows: shown, openId: shown.some((r) => r.id === get().openId) ? get().openId : null });
  },

  /** "Stop the lessons": the switch goes off and the tip rows leave now. */
  stopTips() {
    useSettingsStore.getState().setTipMessages(false);
    return get().sync();
  },

  dismiss(id) {
    set({ rows: get().rows.filter((r) => r.id !== id), openId: get().openId === id ? null : get().openId });
    lifecycleDismiss(id).catch(() => {});
  },
}));
/**
 * A lesson or the quiz picked in Settings > Help > Lessons, inline or handed to the main window from
 * the Settings window (`settings-window-action`): that window has the reader. `lesson:<n>` delivers
 * lesson n into the lessons' thread and opens it (`pickTip`), `quiz` opens the quiz. Answers whether
 * `action` was one of these.
 */
export function runLessonAction(action) {
  const lesson = /^lesson:(\d+)$/.exec(String(action));
  if (lesson) { void useLifecycleStore.getState().pickTip(Number(lesson[1])); return true; }
  if (action === 'quiz') { useLifecycleStore.getState().openQuiz(); return true; }
  return false;
}

/** The delivered lessons this app can show, oldest first: the one thread they read as. */
export function tipThread(rows) {
  return rows.filter((r) => r.kind === 'tip' && lifecycleSubjectKey(r)).sort((a, b) => a.atMs - b.atMs);
}

/**
 * `rows` (newest first) with the lessons folded into one row, as a mail thread is: the newest
 * lesson, unread while any lesson is, with `threadIds` (every lesson's id, oldest first). It takes
 * the newest lesson's place; the other kinds stay as they are.
 */
export function collapseTips(rows) {
  const thread = tipThread(rows);
  if (!thread.length) return rows.filter((r) => r.kind !== 'tip');
  const newest = thread[thread.length - 1];
  const head = { ...newest, seen: thread.every((r) => r.seen), threadIds: thread.map((r) => r.id) };
  const out = [];
  for (const r of rows) {
    if (r.kind !== 'tip') out.push(r);
    else if (r.id === newest.id) out.push(head);
  }
  return out;
}

/**
 * The lessons of the thread row `head` (collapseTips) drawn under it, oldest first, while the
 * thread is unfolded; none for a lone lesson or another row.
 */
export function tipThreadMembers(head, rows, unfolded) {
  if (!unfolded || !(head?.threadIds?.length > 1)) return [];
  return tipThread(rows).filter((r) => head.threadIds.includes(r.id));
}

/** The lesson a click on the lessons' thread opens: the oldest unread one, else the newest. */
export function tipThreadTarget(rows) {
  const thread = tipThread(rows);
  return thread.find((r) => !r.seen) || thread[thread.length - 1] || null;
}
