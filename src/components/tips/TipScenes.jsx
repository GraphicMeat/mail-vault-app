// The samples of tips 6-10 and 12, each over the person's own mail: an app
// window where the option has a place in it (the buttons, a swipe, a message
// going read, the send toast), a small scene where it has none (a
// notification banner, the sidebar's backup check). What a sample does stays
// in the sample: no click on it reaches a message, a store, the daemon or a
// server, and a control in it never picks the option (the option's own button
// does). Only the sound's play button reaches the app, to play that sound.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BellOff, Mail, MousePointer2, RotateCcw, Undo2, Volume2 } from 'lucide-react';
import '../../styles/tips.css';
import { useT } from '../../i18n/index.js';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { previewNotificationSound } from '../../services/api';
import { applyQuickActionPreset } from '../../utils/quickActionPresets';
import { isQuickActionMark, resolveQuickActions } from '../../utils/quickActions';
import { getSenderName } from '../../utils/emailParser';
import { displayText } from '../../utils/bidiText';
import { CompactEmailRow, EmailRow } from '../EmailRow';
import { EmailActionBar } from '../email/EmailActionBar';
import { SwipeBackdrop } from '../SwipeBackdrop';
import { ReadDelayBar } from '../ReadDelayProgress';
import { formatCountdown } from '../UndoSendToast';
import { BackupStatusBadge } from '../sidebar/AccountRows';
import { Private } from '../privacy/Private';
import { QUICK_ACTION_ENTRY_LABELS as QUICK_ACTION_LABELS } from '../settings/views/QuickActionsEditorView';
import { quickActionColorFor } from '../../utils/quickActionColors';
import { idleSwipe, swipeStep, SWIPE_RELEASE_MS, SWIPE_QUIET_MS } from '../../utils/swipeGesture';
import { FocusRing, MINI_HEADER_PX, MiniWindow, RealRow, Reader, openOf, rowLook, sampleRowProps } from './MiniWorkspace';
import { TIP_SETTINGS, buttonColours, withButtonColours } from './tipSettings';
import { AccountAvatar } from '../ui/AccountAvatar';

const ROWS = 3;
const SEEN = '\\Seen';
const FLAGGED = '\\Flagged';
const noop = () => {};
const keyOf = (email) => `${email._accountId}|${email._mailbox}|${email.uid}`;
// The sample's own copy of a row with a flag set or cleared: the list's row is never touched.
const withFlag = (email, flag, on) => (email.flags?.includes(flag) === on ? email
  : { ...email, flags: on ? [...(email.flags || []), flag] : (email.flags || []).filter((f) => f !== flag) });
const stop = (event) => event.stopPropagation();

/** The window as the person has it (TipPreview's `own`): beside or below, their rows' look. */
function ownWindow(ctx) {
  const beside = ctx.layoutMode !== 'two-column';
  return {
    layout: beside ? 'beside' : 'below',
    look: rowLook(beside ? 'compact' : ctx.emailListStyle, ctx.listDensity, ctx.listPreviewLines),
  };
}

function useRowFrame(look) {
  const unifiedInbox = useMailStore((s) => s.unifiedInbox);
  const accountColors = useSettingsStore((s) => s.accountColors);
  return { Row: look.compact ? CompactEmailRow : EmailRow, props: sampleRowProps(look.height, { unifiedInbox, accountColors }) };
}

/** A small text button under a sample (Reset sample): it acts on the sample, never picks the option. */
function SampleButton({ testId, onClick, children }) {
  return (
    <button type="button" data-testid={testId} onClick={(event) => { event.stopPropagation(); onClick(); }}
      className="inline-flex items-center gap-1 text-mail-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent rounded">
      {children}
    </button>
  );
}

// ── Tip 6: the buttons ─────────────────────────────────────────────────────────────────────────

// What takes a row out of the list: it goes from the sample as it would from the list.
const REMOVES = new Set(['archive', 'unarchive', 'delete', 'deleteServer', 'deleteEverywhere', 'move', 'moveTo', 'spam']);
const LEAVE_MS = 180;
const NOTE_MS = 3500;
// The reader's actions all get a handler, or the bar hides them; each is a no-op here.
const READER_HANDLERS = Object.fromEntries([
  'onReply', 'onReplyAll', 'onForward', 'onArchive', 'onDelete', 'onDeleteEverywhere', 'onMove',
  'onToggleRead', 'onToggleFlag', 'onSpam', 'onApplyLocalLabel', 'onReplyTemplate', 'onOpenInWindow',
  'onViewSource', 'onExport', 'onToggleEmailTheme',
].map((name) => [name, noop]));
// The open email under the playground: tall enough for its buttons, subject and a few lines.
const READER_PX = 260;

/**
 * Tip 6: a window to play in. The person's five newest messages, each row with the preset's row
 * buttons as the list draws them (on hover, and always on the open one), the open email with the
 * preset's reader buttons. A button acts on the sample's own copy of the rows: archive, delete, move
 * and junk take the row away, star and read flip, snooze takes it away with a note, the rest say
 * once that no mail is changed. The rows' quick actions are in their preview mode, so none reaches a
 * message: the sample reads which one was pressed and does it to its copy.
 */
export function ActionsPlayground({ data, ctx, preset, hint = false }) {
  const t = useT();
  // The preset's buttons in the colours the person has (tip 6's colour group sets them).
  const quick = useMemo(() => withButtonColours(applyQuickActionPreset(ctx.quickActions, null, preset), buttonColours(ctx.quickActions)),
    [ctx.quickActions, preset]);
  const reduced = useReducedMotion();
  const [pointed, setPointed] = useState(false);
  const rowConfig = resolveQuickActions(quick, 'row').config;
  const readerConfig = resolveQuickActions(quick, 'reader').config;
  // The list is the subject here: the whole width, so the row buttons do not cover the subject.
  const look = rowLook(ctx.emailListStyle, ctx.listDensity, ctx.listPreviewLines);
  const { Row, props } = useRowFrame(look);
  const fresh = () => data.emails.map((email) => ({ email, leaving: false }));
  const [rows, setRows] = useState(fresh);
  const [openKey, setOpenKey] = useState(() => (data.emails[0] ? keyOf(data.emails[0]) : null));
  const [note, setNote] = useState(null);
  const told = useRef(false);
  const timers = useRef([]);
  const later = (fn, ms) => { timers.current.push(setTimeout(fn, ms)); };
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const reset = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setRows(fresh());
    setOpenKey(data.emails[0] ? keyOf(data.emails[0]) : null);
    setNote(null);
  };
  // New mail while the tip is open starts the sample over; a refresh of the same messages does not.
  const newest = data.emails.map(keyOf).join('\n');
  useEffect(reset, [newest]);

  const staying = rows.filter((row) => !row.leaving);
  const open = staying.find((row) => keyOf(row.email) === openKey) || staying[0] || null;
  const say = (key) => {
    setNote(key);
    later(() => setNote((now) => (now === key ? null : now)), NOTE_MS);
  };
  const change = (key, fn) => setRows((all) => all.map((row) => (keyOf(row.email) === key ? { ...row, email: fn(row.email) } : row)));
  const remove = (key) => {
    const at = staying.findIndex((row) => keyOf(row.email) === key);
    const next = staying[at + 1] || staying[at - 1];
    setRows((all) => all.map((row) => (keyOf(row.email) === key ? { ...row, leaving: true } : row)));
    later(() => setRows((all) => all.filter((row) => !(row.leaving && keyOf(row.email) === key))), LEAVE_MS);
    if (key === keyOf(open?.email || {})) setOpenKey(next ? keyOf(next.email) : null);
  };
  const act = (action, key) => {
    if (REMOVES.has(action)) return remove(key);
    if (action === 'snooze') { remove(key); return say('tips.t6.snoozed'); }
    if (action === 'star') return change(key, (email) => withFlag(email, FLAGGED, !email.flags?.includes(FLAGGED)));
    if (action === 'unstar') return change(key, (email) => withFlag(email, FLAGGED, false));
    if (action === 'toggleRead') return change(key, (email) => withFlag(email, SEEN, !email.flags?.includes(SEEN)));
    if (action === 'markRead') return change(key, (email) => withFlag(email, SEEN, true));
    if (action === 'markUnread') return change(key, (email) => withFlag(email, SEEN, false));
    if (!told.current) {
      told.current = true;
      say('tips.t6.sampleNote');
    }
    return undefined;
  };
  // A row's clicks: one on a quick action (in the row or the wheel it opened, a portal React still
  // routes through here) is done to the sample and goes on, so the wheel closes as in the list; the
  // star flips; anything else in the row opens it in the sample and stops there. A click from the
  // wheel's portal that is no action (its backdrop: a click anywhere outside the wheel) goes on to
  // close it: stopped here, it left the wheel open for good.
  const rowClick = (key) => (event) => {
    const target = event.target;
    const button = target.closest?.('[data-quick-action]');
    if (button) { act(button.dataset.quickAction, key); return; }
    if (!event.currentTarget.contains(target)) return;
    if (target.closest?.('.quick-actions-trigger, [role="menu"]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (target.closest?.('[data-testid="star-toggle"]')) act('star', key);
    else setOpenKey(key);
  };
  const stopAll = (event) => { event.preventDefault(); event.stopPropagation(); };

  const list = rows.map(({ email, leaving }) => {
    const key = keyOf(email);
    const selected = !leaving && key === keyOf(open?.email || {});
    return (
      <RealRow key={key} height={leaving ? 0 : look.height} selected={selected} data-leaving={leaving ? 'true' : undefined}
        style={{ position: 'relative', height: leaving ? 0 : look.height, opacity: leaving ? 0 : 1, overflow: 'hidden', transition: `height ${LEAVE_MS}ms ease, opacity ${LEAVE_MS}ms ease` }}
        onClickCapture={rowClick(key)}>
        <Row rowId={`tip6:${key}`} email={email} isSelected={selected} pinActions={selected} configOverride={rowConfig} {...props} />
      </RealRow>
    );
  });
  const reader = open
    ? (height) => (
      <Reader open={openOf(open.email)} height={height} lines={2}
        toolbar={(
          <div className="mb-1.5 -mx-1" data-testid="sample-reader-actions">
            <EmailActionBar email={open.email} variant="single" configOverride={readerConfig} preview
              onActionPreview={(entry) => act(entry.action, keyOf(open.email))} {...READER_HANDLERS}
              isArchived={false} isRead={!!open.email.flags?.includes(SEEN)} isLocalOnly={false} isSentEmail={false} singleRecipient={false} />
          </div>
        )} />
    )
    : null;

  // Where to start, until the pointer comes in: a pointer that goes over the open row's buttons.
  const pointer = hint && !pointed && staying.length > 0 ? (
    <span data-testid="actions-hint" aria-hidden="true" className={`tip-pointer-hint${reduced ? ' is-still' : ''}`}
      style={{ top: MINI_HEADER_OFFSET + look.height / 2 }}>
      <MousePointer2 size={22} fill="currentColor" />
    </span>
  ) : null;
  return (
    <div data-testid="actions-playground" onClick={stop} onMouseEnter={() => setPointed(true)}>
      <MiniWindow data={data} layout="below" look={look} rowsPx={data.emails.length * look.height} count={staying.length}
        readerPx={READER_PX} live reader={reader} onDoubleClickCapture={stopAll} noSidebar overlay={pointer}>
        {list}
        {!staying.length && <p className="m-0 px-3 py-2 text-mail-text-muted">{t('tips.t6.empty')}</p>}
      </MiniWindow>
      <div className="flex items-center gap-3 mt-1.5 px-0.5 text-[12px] min-h-[20px]">
        <span data-testid="sample-note" role="status" className="text-mail-text-muted">{note ? t(note) : ''}</span>
        <span className="ml-auto"><SampleButton testId="sample-reset" onClick={reset}>{t('tips.t6.resetSample')}</SampleButton></span>
      </div>
    </div>
  );
}

// Where the first row sits in a window: under the window's top border and the list's header.
const MINI_HEADER_OFFSET = MINI_HEADER_PX + 1;

/**
 * Tip 6's button colours: the newest message open with the reader's buttons (the preset the person
 * has) in that colour style. Custom colors adds a colour well per button, as Settings' editor has
 * them; a colour picked there sets Custom colors with it. The bar's buttons do nothing.
 */
const READER_TOOLS = new Set(['open', 'source', 'theme', 'keep']);

// `palette`: the buttons' colour style (neutral / semantic / custom), not the app's colour set.
export function ButtonColoursSample({ data, ctx, palette: buttonStyle }) {
  const t = useT();
  const quick = useMemo(() => withButtonColours(ctx.quickActions, { ...buttonColours(ctx.quickActions), palette: buttonStyle }), [ctx.quickActions, buttonStyle]);
  const readerConfig = resolveQuickActions(quick, 'reader').config;
  const newest = data.emails[0];
  // A colour for each button the sample shows (the reader's own, less its tools: dark mode, more).
  const entries = readerConfig.entries.filter((entry) => !isQuickActionMark(entry) && QUICK_ACTION_LABELS[entry.action] && !READER_TOOLS.has(entry.action));
  return (
    <div data-testid="button-colours-sample" onClick={stop}>
      <div className="rounded-[10px] border border-mail-border bg-mail-bg overflow-hidden" inert="">
        {newest && (
          <Reader open={openOf(newest)} lines={1}
            toolbar={(
              <div className="mb-1.5 -mx-1">
                <EmailActionBar email={newest} variant="single" configOverride={readerConfig} preview onActionPreview={noop} {...READER_HANDLERS}
                  isArchived={false} isRead isLocalOnly={false} isSentEmail={false} singleRecipient={false} />
              </div>
            )} />
        )}
      </div>
      {buttonStyle === 'custom' && (
        <ul className="m-0 mt-2 p-0 list-none flex flex-wrap gap-1.5" aria-label={t('quickActions.color')}>
          {entries.map((entry) => {
            const label = t(QUICK_ACTION_LABELS[entry.action]);
            const colour = quickActionColorFor(entry, 'custom');
            return (
              <li key={entry.action} className="inline-flex items-center gap-1.5 pl-1 pr-2 py-0.5 rounded-full border border-mail-border text-xs text-mail-text">
                <input type="color" data-testid="button-colour" data-action={entry.action} aria-label={`${t('quickActions.color')} ${label}`}
                  value={entry.color || '#a0a0b6'} className="w-5 h-5 p-0 border-0 bg-transparent cursor-pointer"
                  onChange={(event) => TIP_SETTINGS.quickActionPalette.colour(entry.action, event.target.value.toLowerCase())} />
                <span style={entry.color ? { color: colour } : undefined}>{label}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ── Tip 7: swipes ──────────────────────────────────────────────────────────────────────────────

const SWIPE_SIDE = { swipeLeftAction: 'left', swipeRightAction: 'right' };
const SLIDE = '38%';
const REPLAY_MS = 260;
const SNAP = 'transform 180ms ease-out';

/**
 * The sample row's own swipe: a two-finger trackpad swipe read as the list reads it (wheel deltaX
 * through utils/swipeGesture.js, released after a quiet moment) or a mouse drag, the row following
 * the fingers on this sample's side only, and snapping back when let go. Nothing runs: a swipe here
 * moves the sample. Answers the row's offset in px (null: not being swiped) and the handlers.
 */
function useSampleSwipe(side) {
  const [offset, setOffset] = useState(null);
  const surface = useRef(null);
  const state = useRef(idleSwipe);
  const timer = useRef(null);
  const drag = useRef(null);
  const sided = (x) => (side === 'left' ? Math.min(0, x) : Math.max(0, x));
  useEffect(() => {
    const el = surface.current;
    if (!el) return undefined;
    const arm = () => {
      clearTimeout(timer.current);
      const swallowing = state.current.phase === 'swallow';
      timer.current = setTimeout(() => {
        state.current = swipeStep(state.current, { type: swallowing ? 'quiet' : 'release' }, { width: el.offsetWidth });
        if (state.current.outcome || state.current.phase === 'idle') setOffset(0);
        if (state.current.phase !== 'idle') arm();
      }, swallowing ? SWIPE_QUIET_MS : SWIPE_RELEASE_MS);
    };
    // Not passive: a sideways swipe that is ours must not also scroll the page or go back.
    const onWheel = (event) => {
      if (event.ctrlKey) return;
      state.current = swipeStep(state.current, { type: 'wheel', deltaX: event.deltaX, deltaY: event.deltaY }, { width: el.offsetWidth });
      if (state.current.phase === 'tracking') setOffset(sided(state.current.offset));
      if (state.current.preventDefault) event.preventDefault();
      arm();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { el.removeEventListener('wheel', onWheel); clearTimeout(timer.current); };
  }, [side]);
  useEffect(() => () => { drag.current?.end(); }, []);
  const onMouseDown = (event) => {
    if (event.button !== 0) return;
    const from = event.clientX;
    const move = (e) => {
      const x = e.clientX - from;
      if (Math.abs(x) > 3) drag.current.moved = true;
      setOffset(sided(x));
    };
    const end = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', end);
      setOffset(0);
      drag.current = drag.current?.moved ? { moved: true, end: noop } : null;
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', end);
    drag.current = { moved: false, end };
  };
  // A click that ended a drag is the drag's, not a replay.
  const dragged = () => {
    const was = !!drag.current?.moved;
    drag.current = null;
    return was;
  };
  return { offset, surface, onMouseDown, dragged, rest: () => setOffset(null) };
}

/**
 * Tip 7: the app window with the open row slid aside, uncovering what that swipe does (the list's
 * own swipe backdrop). Two fingers on the trackpad or a mouse drag slide the row for real, with the
 * fingers, and it snaps back; a click plays the slide again. Only the sample moves.
 */
export function SwipeSample({ data, ctx, setting, value }) {
  const t = useT();
  const side = SWIPE_SIDE[setting];
  const { layout, look } = ownWindow(ctx);
  const { Row, props } = useRowFrame(look);
  const [slid, setSlid] = useState(true);
  const timer = useRef(null);
  const swipe = useSampleSwipe(side);
  useEffect(() => () => clearTimeout(timer.current), []);
  const play = (event) => {
    event?.stopPropagation();
    if (swipe.dragged()) return;
    swipe.rest();
    clearTimeout(timer.current);
    setSlid(false);
    timer.current = setTimeout(() => setSlid(true), REPLAY_MS);
  };
  // Being swiped (or just let go): the fingers' offset; else the demonstration's slide.
  const live = swipe.offset != null;
  const transform = live ? `translateX(${swipe.offset}px)` : `translateX(${slid ? `${side === 'left' ? '-' : ''}${SLIDE}` : '0'})`;
  const transition = live ? (swipe.offset === 0 ? SNAP : 'none') : (slid ? 'transform 320ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none');
  const emails = data.emails.slice(0, ROWS);
  const [first, ...rest] = emails;
  const rows = [
    // The row clips its slide; its outline sits on a frame around it, its label in the header above.
    first && (
      <div key="swiped" className="relative flex-none">
      <RealRow height={look.height} selected style={{ position: 'relative', height: look.height, overflow: 'hidden' }}>
        <SwipeBackdrop side={side} action={value} height={look.height} />
        <div data-testid="swipe-row" inert="" className="absolute inset-0 bg-mail-surface" style={{ transform, transition }}>
          <Row rowId={`tip7:${first.uid}`} email={first} isSelected threadSlot={false} {...props} />
        </div>
        <button type="button" ref={swipe.surface} data-testid="swipe-play" aria-label={t('tips.t7.play')} title={t('tips.t7.play')}
          className="absolute inset-0 w-full h-full cursor-grab active:cursor-grabbing bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-mail-accent"
          onClick={play} onMouseDown={swipe.onMouseDown} />
      </RealRow>
      <FocusRing part="row" at="above" />
      </div>
    ),
    ...rest.map((email) => (
      <div key={keyOf(email)} inert="">
        <RealRow height={look.height} selected={false}>
          <Row rowId={`tip7:${email.uid}`} email={email} isSelected={false} {...props} />
        </RealRow>
      </div>
    )),
  ].filter(Boolean);
  return (
    <MiniWindow data={data} layout={layout} look={look} rowsPx={rows.length * look.height} count={data.emails.length} live
      reader={first ? (height) => <Reader open={openOf(first)} height={height} lines={layout === 'below' ? 2 : 4} inert="" /> : null}>
      {rows}
    </MiniWindow>
  );
}

// ── Tip 8: marking read ────────────────────────────────────────────────────────────────────────

const AT_ONCE_MS = 600;
// How long a read row is held before the sample opens it unread again.
const HOLD_MS = 1500;
const REDUCE = '(prefers-reduced-motion: reduce)';

/** Whether the person asked for reduced motion (matchMedia is absent in some test environments). */
function useReducedMotion() {
  const [reduced, setReduced] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(REDUCE)?.matches);
  useEffect(() => {
    const mq = typeof window !== 'undefined' ? window.matchMedia?.(REDUCE) : null;
    if (!mq?.addEventListener) return undefined;
    const change = () => setReduced(mq.matches);
    mq.addEventListener('change', change);
    return () => mq.removeEventListener('change', change);
  }, []);
  return reduced;
}

/**
 * Tip 8: the app window with the newest message open, unread (bold), then read as the option reads
 * it, over and over: at once, or after the delay with the reader's progress bar; held read a moment,
 * then opened unread again. Manually stays unread. With reduced motion nothing loops: the end state,
 * with a line that says what happened. The row is the sample's own copy.
 */
export function MarkReadSample({ data, ctx, value }) {
  const t = useT();
  const { layout, look } = ownWindow(ctx);
  const { Row, props } = useRowFrame(look);
  const reduced = useReducedMotion();
  // A delay not picked yet is shown at the 3 seconds picking it sets (tipSettings).
  const seconds = ctx.markAsReadMode === 'delay' ? ctx.markAsReadDelay : 3;
  const loops = value !== 'manual' && !reduced;
  const [opened, setOpened] = useState(false);
  const [cycle, setCycle] = useState(0);
  useEffect(() => {
    setOpened(false);
    if (!loops) return undefined;
    const readMs = value === 'delay' ? seconds * 1000 : AT_ONCE_MS;
    const read = setTimeout(() => setOpened(true), readMs);
    const again = setTimeout(() => setCycle((n) => n + 1), readMs + HOLD_MS);
    return () => { clearTimeout(read); clearTimeout(again); };
  }, [loops, value, seconds, cycle]);
  const read = value !== 'manual' && (reduced || opened);
  const emails = data.emails.slice(0, ROWS);
  const first = emails[0] && withFlag(emails[0], SEEN, read);
  // The open row is what changes (bold, then not): it is outlined.
  const rows = [first, ...emails.slice(1)].filter(Boolean).map((email, index) => (
    <RealRow key={keyOf(email)} height={look.height} selected={index === 0}>
      <Row rowId={`tip8:${email.uid}`} email={email} isSelected={index === 0} {...props} />
      {index === 0 && <FocusRing part="row" at="above" />}
    </RealRow>
  ));
  const still = reduced && value !== 'manual'
    ? (value === 'delay' ? t('tips.t8.stillDelay', { seconds: t('common.secondCount', { count: seconds }) }) : t('tips.t8.stillAuto'))
    : null;
  return (
    <div data-testid="mark-read-sample" data-read={String(read)}>
      <MiniWindow data={data} layout={layout} look={look} rowsPx={rows.length * look.height} count={data.emails.length}
        reader={first ? (height) => (
          <Reader open={openOf(first)} height={height} lines={layout === 'below' ? 2 : 4}
            toolbar={value === 'delay' && loops && !read ? <div className="-mx-3 -mt-2 mb-1.5"><ReadDelayBar key={cycle} durationMs={seconds * 1000} /></div> : null} />
        ) : null}>
        {rows}
      </MiniWindow>
      {still && <p data-testid="mark-read-still" className="m-0 mt-1.5 px-0.5 text-[12px] text-mail-text-muted">{still}</p>}
    </div>
  );
}

// ── Tip 9: undo send ───────────────────────────────────────────────────────────────────────────

const SENT_HOLD_MS = 2500;

/**
 * Tip 9: the app window with the send toast at its foot, as the app shows it after Send: a reply to
 * the newest message counting the option's seconds down with Undo, then Sent and again. Off sends
 * at once: Sent, no Undo. Undo here stops the sample's send ("Not sent"), nothing else; Reset sample
 * starts it over. The rows and the reader take no clicks: only the toast's Undo and Reset sample do.
 */
export function UndoSendSample({ data, ctx, value }) {
  const t = useT();
  const pa = usePrivateAttr();
  const { layout, look } = ownWindow(ctx);
  const { Row, props } = useRowFrame(look);
  const [left, setLeft] = useState(value);
  const [undone, setUndone] = useState(false);
  const [round, setRound] = useState(0);
  const stopRef = useRef(noop);
  useEffect(() => {
    setLeft(value);
    setUndone(false);
    if (!value) return undefined;
    let timer;
    const tick = (now) => {
      timer = setTimeout(() => {
        if (now > 1) { setLeft(now - 1); tick(now - 1); return; }
        setLeft(0);
        timer = setTimeout(() => { setLeft(value); tick(value); }, SENT_HOLD_MS);
      }, 1000);
    };
    tick(value);
    stopRef.current = () => clearTimeout(timer);
    return () => clearTimeout(timer);
  }, [value, round]);
  const undo = (event) => { event.stopPropagation(); stopRef.current(); setUndone(true); };
  const emails = data.emails.slice(0, ROWS);
  const newest = emails[0];
  const rows = emails.map((email, index) => (
    <RealRow key={keyOf(email)} height={look.height} selected={index === 0}>
      <Row rowId={`tip9:${email.uid}`} email={email} isSelected={index === 0} {...props} />
    </RealRow>
  ));
  const sending = !undone && left > 0;
  // A reply to a reply keeps one prefix, as compose does.
  const base = newest ? displayText(newest.subject, t('common.noSubject')) : '';
  const subject = newest ? (/^re:/i.test(base.trim()) ? base : `Re: ${base}`) : '';
  const recipient = newest ? getSenderName(newest) : '';
  const status = undone ? t('tips.t9.notSent') : sending ? `${t('undoSend.sendingIn')} ${formatCountdown(left)}` : t('undoSend.sent');
  const toast = (
    <div data-testid="undo-send-sample" role="group" aria-label={status}
      className="absolute left-1/2 -translate-x-1/2 bottom-3 flex items-center gap-3 px-4 py-2.5 w-[min(340px,90%)] bg-mail-surface border border-mail-border rounded-xl shadow-lg">
      <div className="w-8 h-8 rounded-full bg-mail-accent/20 flex items-center justify-center flex-shrink-0">
        <Mail size={14} className="text-mail-accent-text" aria-hidden="true" />
      </div>
      <div className="flex-1 min-w-0">
        {subject && <p className="m-0 text-xs font-medium text-mail-text truncate"><Private kind="text">{subject}</Private></p>}
        <p className="m-0 text-xs text-mail-text-muted" aria-live="polite">
          {undone ? t('tips.t9.notSent') : sending
            ? <>{recipient ? t('undoSend.to', { recipient: pa(recipient, 'name') }) : ''}{t('undoSend.sendingIn')}{' '}
              <span className="font-semibold tabular-nums text-mail-text">{formatCountdown(left)}</span></>
            : t('undoSend.sent')}
        </p>
      </div>
      {sending && (
        <button type="button" data-testid="undo-send-undo" onClick={undo}
          className="inline-flex items-center gap-1 text-xs font-medium text-mail-accent-text flex-shrink-0 rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent">
          <Undo2 size={14} aria-hidden="true" />{t('undoSend.undo')}
        </button>
      )}
    </div>
  );
  return (
    <div data-testid="undo-send-window">
      <MiniWindow data={data} layout={layout} look={look} rowsPx={rows.length * look.height} count={data.emails.length} overlay={toast} live
        reader={newest ? (height) => <Reader open={openOf(newest)} height={height} lines={layout === 'below' ? 2 : 4} inert="" /> : null}>
        <div inert="" className="flex flex-col">{rows}</div>
      </MiniWindow>
      <div className="flex items-center mt-1.5 px-0.5 text-[12px] min-h-[20px]">
        <span className="ml-auto">
          <SampleButton testId="sample-reset" onClick={() => setRound((n) => n + 1)}>
            <RotateCcw size={12} aria-hidden="true" />{t('tips.t6.resetSample')}
          </SampleButton>
        </span>
      </div>
    </div>
  );
}

// ── Tip 10: notifications ──────────────────────────────────────────────────────────────────────

/** The desktop a banner lands on: a strip of the screen's top right corner. */
function Desk({ children }) {
  return (
    <div className="relative h-[112px] rounded-[10px] border border-mail-border overflow-hidden flex items-start justify-end p-3"
      style={{ background: 'linear-gradient(135deg, var(--mail-accent-tint), var(--mail-surface-hover))' }}>
      {children}
    </div>
  );
}

/**
 * Tip 10: what new mail shows on the desktop. On: the banner the app sends for the newest message,
 * as it fills it (services/nativeArrival.js): the sender over the subject, or, with previews off in
 * Settings, "New email" and the account. Off: no banner.
 */
export function NotificationSample({ data, value }) {
  const t = useT();
  const pa = usePrivateAttr();
  const showPreview = useSettingsStore((s) => s.notificationSettings?.showPreview !== false);
  const accounts = useMailStore((s) => s.accounts);
  if (value === 'off') {
    return (
      <Desk>
        <span className="m-auto inline-flex items-center gap-1.5 text-xs text-mail-text-muted">
          <BellOff size={14} aria-hidden="true" />{t('tips.t10.noBanners')}
        </span>
      </Desk>
    );
  }
  const newest = data.emails[0];
  const accountEmail = (accounts || []).find((account) => account.id === newest?._accountId)?.email || '';
  const title = showPreview && newest ? <Private kind="name">{getSenderName(newest) || t('notify.arrival.unknownSender')}</Private> : t('notify.arrival.newEmail');
  const body = showPreview && newest
    ? <Private kind="text">{displayText(newest.subject, t('common.noSubject'))}</Private>
    : t('notify.arrival.singlePrivateBody', { accountEmail: pa(accountEmail, 'email') });
  return (
    <Desk>
      <div data-testid="notification-banner" role="img" aria-label={t('tips.t10.title')}
        className="w-[300px] max-w-full flex gap-2.5 p-2.5 rounded-2xl border border-mail-border bg-mail-surface/95 shadow-lg text-left">
        <span aria-hidden="true" className="flex-none w-8 h-8 rounded-lg grid place-items-center bg-mail-accent-fill text-white">
          <Mail size={16} />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-[10.5px] font-semibold uppercase tracking-wide text-mail-text-muted">MailVault</span>
          <b data-testid="notification-title" className="block truncate text-[12.5px] text-mail-text">{title}</b>
          <span data-testid="notification-body" className="block truncate text-xs text-mail-text">{body}</span>
        </span>
      </div>
    </Desk>
  );
}

/** Tip 10's sound: a button that plays it, as Settings' Preview sound does. Playing picks nothing. */
export function SoundPlay({ value }) {
  const t = useT();
  const [playing, setPlaying] = useState(false);
  const label = t('tips.t10.play', { sound: value });
  const play = async (event) => {
    event.stopPropagation();
    setPlaying(true);
    try { await previewNotificationSound(value); } catch { /* a sound that cannot play stays quiet */ } finally { setPlaying(false); }
  };
  return (
    <button type="button" data-testid="sound-play" aria-label={label} title={label} disabled={playing} onClick={play}
      className="inline-flex items-center gap-1.5 mx-2.5 mb-2 px-2.5 py-1 rounded-full border border-mail-border text-xs text-mail-text hover:bg-mail-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent">
      <Volume2 size={13} aria-hidden="true" />{label}
    </button>
  );
}

// ── Tip 12: backups ────────────────────────────────────────────────────────────────────────────

/**
 * Tip 12: the open account's row in the sidebar with the backup check the app draws there while
 * automatic backup runs, and when the next one comes. Backups run while the app is idle, so the
 * next one is named by the schedule, not a clock time. Off: no check, "Backups off".
 */
export function BackupSample({ data, value }) {
  const t = useT();
  const activeAccountId = useMailStore((s) => s.activeAccountId);
  const location = useSettingsStore((s) => s.sidebarBackupStatusLocation);
  const account = data.accounts.find((a) => a.id === activeAccountId) || data.accounts[0];
  const on = value !== 'off';
  return (
    <div inert="" className="rounded-[10px] border border-mail-border bg-mail-surface p-2 text-left">
      <div data-testid="backup-account-row" className="flex items-center gap-2 px-2 py-1.5 rounded-md bg-mail-accent-tint text-mail-accent-text text-[13px] min-w-0">
        <AccountAvatar aria-hidden="true" className="flex-none w-5 h-5 rounded-full grid place-items-center text-white text-[10px] font-bold"
          color={account?.color} initial={account?.initial} image={account?.image} />
        <span className="truncate min-w-0 flex-1">{account?.name}</span>
        {on && <BackupStatusBadge health="success" title={t('sidebar.backupUpDate')} location={location === 'hidden' ? 'row' : location} onClick={noop} />}
      </div>
      <p className="m-0 mt-1 px-2 text-xs text-mail-text-muted">{on ? t(`tips.t12.next.${value}`) : t('tips.t12.backupsOff')}</p>
    </div>
  );
}
