// The dock of kept emails (bookmarks), as a view both apps render: props in, callbacks out, no
// store, no service, no Tauri (keep/__tests__/keepViewPurity.test.js). Desktop's container is
// components/KeepDock.jsx; the phone's is mobile/KeepDock.jsx. The rules are shared/keep.js.
//
// - `stacks`: `keptStacks(...)`, one pill per sender drawn like a minimized compose, a bookmark where
//   compose has its avatar: one email shows its subject over its sender, a group its sender over the
//   newest subject with the count on the bookmark.
// - `expandedKey`: the group whose panel the app holds open (a tap); `onExpand(key | null)` asks to
//   change it. Mouse hover and keyboard focus peek a group's panel without asking the app. One email
//   has no panel: its pill already says what it is, and a click or tap opens it.
// - `onOpen(item)`, `onRemove(id)` (one email), `onCloseStack(key)` (the whole pill), `onMove(dock)`:
//   the grip moves the dock, and a finger moves it from any pill too.
// - `contained`: drawn inside a window of its own (a lesson's sample), at its top edge, not moved.
// Nothing here removes by clicking a pill: only the X buttons beside it and in the panel remove.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useT, useViewEnv } from '../settings/views/viewContext';
import { useExpandedStack } from './useExpandedStack';
import { BOTTOM_CLEARANCE, bubbleLabel, keepId, nudgeDock, snapDock } from '../../shared/keep';
import '../../styles/keep.css';

const isTouch = pointerType => pointerType === 'touch';
// keep.css's space between a pill and the panel under (or over) it.
const PANEL_GAP = 6;

/** A bookmark ribbon (lucide's), inline so the phone bundle draws it too. */
const BookmarkGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
  </svg>
);

/** Escape and a press outside the dock fold the open panel and any peek; nothing is removed. */
function useDismissPanels(rootRef, active, dismiss) {
  useEffect(() => {
    if (!active) return undefined;
    const onKey = event => {
      if (event.key !== 'Escape') return;
      // Another layer holding focus (a field, a dialog) keeps its own Escape; the dock's is for the page and the dock.
      const { target } = event;
      const ours = target === document || target === document.body || rootRef.current?.contains(target);
      if (!ours) return;
      // The fold is this Escape's whole job: the app's own Escape (close a reader, leave a page) must not also run.
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    const onPress = event => { if (!rootRef.current?.contains(event.target)) dismiss(); };
    // Capture phase: the app's own Escape and press handlers may stop the event before it bubbles here.
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPress, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPress, true);
    };
  }, [active, dismiss, rootRef]);
}

/** The dock follows a drag by a transform; let go, it snaps to the nearer side at that height. */
const shiftDock = (root, dx, dy) => { root.style.transform = `translate(${dx}px, ${dy}px)`; };
function dropDock(root, onMove) {
  const rect = root.getBoundingClientRect();
  root.style.transform = '';
  onMove(snapDock(rect, { width: window.innerWidth, height: window.innerHeight }));
}

// How far (px) a finger on a pill travels before it moves the dock instead of tapping the pill.
const PILL_DRAG_SLOP = 10;
// The click a pill drag can still end in is not a tap: swallowed for this long.
const CLICK_SWALLOW_MS = 400;

/**
 * A finger moves the dock from any pill, not only the grip: on a phone the grip is a thin strip a
 * finger rarely finds. A finger that stays within the slop taps the pill as before; mouse and pen
 * keep the grip alone (a mouse press on a pill opens or folds it). Handlers for the dock's root.
 */
function usePillDrag(rootRef, onMove, off) {
  const drag = useRef(null);
  const swallowUntil = useRef(0);
  if (off) return {};
  const reset = () => {
    drag.current = null;
    if (rootRef.current) rootRef.current.style.transform = '';
  };
  // Capture: a pill is a React Aria button in the built apps, and its presses do not bubble here.
  return {
    onPointerDownCapture: event => {
      const pill = event.target.closest?.('.keep-bubble');
      if (!isTouch(event.pointerType) || !pill) return;
      const d = { id: event.pointerId, x: event.clientX, y: event.clientY, moving: false };
      drag.current = d;
      // The pill's press handling releases the finger, so a quick move off the pill would go to the
      // page under it. Take it back once that has run.
      setTimeout(() => {
        if (drag.current !== d) return;
        try { pill.setPointerCapture?.(d.id); } catch { /* already lifted */ }
      });
    },
    onPointerMoveCapture: event => {
      const d = drag.current;
      if (!d || event.pointerId !== d.id) return;
      const dx = event.clientX - d.x;
      const dy = event.clientY - d.y;
      if (!d.moving) {
        if (Math.hypot(dx, dy) < PILL_DRAG_SLOP) return;
        d.moving = true;
        try { rootRef.current.setPointerCapture?.(event.pointerId); } catch { /* the drag still follows the finger */ }
      }
      shiftDock(rootRef.current, dx, dy);
    },
    onPointerUpCapture: event => {
      const d = drag.current;
      if (!d || event.pointerId !== d.id) return;
      drag.current = null;
      if (!d.moving) return;
      swallowUntil.current = Date.now() + CLICK_SWALLOW_MS;
      dropDock(rootRef.current, onMove);
    },
    onPointerCancelCapture: reset,
    onClickCapture: event => {
      if (Date.now() >= swallowUntil.current) return;
      swallowUntil.current = 0;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

/** The handle that moves the dock: a drag drops it on the nearer side, arrow keys nudge it. */
function Grip({ dock, rootRef, onMove }) {
  const t = useT();
  const start = useRef(null);
  const moved = useRef(false);
  const shift = (dx, dy) => shiftDock(rootRef.current, dx, dy);
  const drop = () => dropDock(rootRef.current, onMove);
  return (
    <button
      type="button"
      className="keep-grip"
      data-testid="keep-dock-grip"
      aria-label={t('keep.move')}
      title={t('keep.move')}
      onPointerDown={event => {
        // Capture keeps the drag on the grip past its edge; a pointer that already ended has none to give.
        try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* the drag still follows the grip */ }
        start.current = { x: event.clientX, y: event.clientY };
        moved.current = false;
      }}
      onPointerMove={event => {
        if (!start.current) return;
        moved.current = true;
        shift(event.clientX - start.current.x, event.clientY - start.current.y);
      }}
      onPointerUp={() => {
        if (!start.current) return;
        start.current = null;
        // A plain click on the grip must not re-snap (and lift) a dock that has grown taller than its room.
        if (moved.current) drop();
      }}
      onPointerCancel={() => { start.current = null; rootRef.current.style.transform = ''; }}
      onKeyDown={event => {
        const fit = { height: rootRef.current.getBoundingClientRect().height, viewportHeight: window.innerHeight };
        const next = nudgeDock(dock, event.key, fit);
        if (next === dock) return;
        event.preventDefault();
        onMove(next);
      }}
    ><span aria-hidden="true" className="keep-grip-dots" /></button>
  );
}

function Row({ item, onOpen, onRemove }) {
  const t = useT();
  const { Private } = useViewEnv();
  return (
    <li className="keep-row-wrap">
      <button type="button" className="keep-row" data-testid="keep-row" onClick={() => onOpen(item)}>
        <span className="keep-row-subject"><Private kind="text">{item.subject || t('common.noSubject')}</Private></span>
      </button>
      <button type="button" className="keep-x" data-testid="keep-row-remove" aria-label={t('keep.remove')}
        title={t('keep.remove')} onClick={() => onRemove(keepId(item))}>×</button>
    </li>
  );
}

function Panel({ stack, onOpen, onRemove, onClose }) {
  const t = useT();
  const { Private } = useViewEnv();
  const panelRef = useRef(null);
  const [flip, setFlip] = useState(false);
  // The panel opens under its pill; one that would run under the foot opens above it instead, when there is room.
  useLayoutEffect(() => {
    // The panel's parent is its stack (a child's layout effect runs before the stack's ref is set).
    const stack = panelRef.current.parentElement.getBoundingClientRect();
    const { height } = panelRef.current.getBoundingClientRect();
    setFlip(stack.bottom + PANEL_GAP + height > window.innerHeight - BOTTOM_CLEARANCE && stack.top - PANEL_GAP - height >= 0);
  }); // every render: a moved dock or a changed list changes the room, and an unchanged flip bails out
  return (
    <div ref={panelRef} className="keep-panel" data-testid="keep-panel" data-flip={flip ? '' : undefined}>
      <div className="keep-panel-head">
        <span className="keep-panel-name"><Private kind="name">{stack.sender.name || stack.sender.address}</Private></span>
        <span className="keep-panel-count">{stack.items.length}</span>
        <button type="button" className="keep-x" data-testid="keep-panel-close" aria-label={t('keep.closeStack')}
          title={t('keep.closeStack')} onClick={onClose}>×</button>
      </div>
      <ul className="keep-rows">
        {stack.items.map(item => <Row key={keepId(item)} item={item} onOpen={onOpen} onRemove={onRemove} />)}
      </ul>
    </div>
  );
}

function Stack({ stack, expanded, peeking, hushed, onExpand, onPeek, onOpen, onRemove, onCloseStack }) {
  const t = useT();
  const { Private, privateAttr } = useViewEnv();
  // A press focuses the bubble too; only keyboard focus peeks, or a tap that folds the panel would reopen it.
  const pressed = useRef(false);
  const count = stack.items.length;
  const group = count > 1;
  // Another group held open keeps its panel alone: a hover over a neighbour does not stack a second one on it.
  const showPanel = group && (expanded || (peeking && !hushed));
  const name = stack.sender.name || stack.sender.address || '';
  const newest = stack.items[0];
  const subject = newest.subject || t('common.noSubject');
  const open = item => { onPeek(false); onExpand(null); onOpen(item); };
  const close = () => { onPeek(false); onCloseStack(stack.key); onExpand(null); };
  return (
    <div
      className="keep-stack"
      data-testid="keep-stack"
      onPointerEnter={event => { if (!isTouch(event.pointerType)) onPeek(true); }}
      onPointerLeave={() => onPeek(false)}
      onFocus={() => { if (!pressed.current) onPeek(true); }}
      onBlur={event => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        pressed.current = false;
        onPeek(false);
      }}
    >
      <button
        type="button"
        className="keep-bubble"
        data-testid="keep-bubble"
        data-group={group ? '' : undefined}
        aria-expanded={group ? expanded : undefined}
        aria-label={t('keep.stack', { name: privateAttr(name, 'name'), count })}
        // The whole subject, past the pill's ellipsis.
        title={group ? undefined : privateAttr(subject, 'text')}
        onPointerDown={() => { pressed.current = true; }}
        onClick={() => {
          if (group) {
            // A click that folds the panel also drops the hover peek the resting pointer would keep it open with.
            if (expanded) onPeek(false);
            onExpand(expanded ? null : stack.key);
          } else open(newest);
        }}
      >
        <span className="keep-bubble-icon" data-testid="keep-bubble-icon" aria-hidden="true">
          <BookmarkGlyph />
          {group && <span className="keep-count" data-testid="keep-count">{bubbleLabel(stack)}</span>}
        </span>
        <span className="keep-bubble-text" aria-hidden="true">
          <span className="keep-bubble-title" data-testid="keep-bubble-title">
            {group ? <Private kind="name">{name}</Private> : <Private kind="text">{subject}</Private>}
          </span>
          <span className="keep-bubble-detail" data-testid="keep-bubble-detail">
            {group ? <Private kind="text">{subject}</Private> : <Private kind="name">{name}</Private>}
          </span>
        </span>
      </button>
      <button type="button" className="keep-x keep-bubble-close" data-testid="keep-bubble-close"
        aria-label={t('keep.closeStack')} title={t('keep.closeStack')} onClick={close}>×</button>
      {showPanel && <Panel stack={stack} onOpen={open} onRemove={onRemove} onClose={close} />}
    </div>
  );
}

export function KeepDockView({ stacks, dock, expandedKey, onExpand, onOpen, onRemove, onCloseStack, onMove, contained = false }) {
  const t = useT();
  const rootRef = useRef(null);
  // The one stack a mouse hover or keyboard focus shows a panel for; a tap's panel is `expandedKey`.
  // A stack that unmounts fires no pointerleave or blur: useExpandedStack drops a peek on a gone stack.
  const [peekKey, setPeekKey] = useExpandedStack(stacks);
  const dismiss = useCallback(() => { setPeekKey(null); onExpand(null); }, [onExpand]);
  useDismissPanels(rootRef, Boolean(expandedKey || peekKey), dismiss);
  const pillDrag = usePillDrag(rootRef, onMove, contained);
  if (!stacks.length) return null;
  return (
    <div
      ref={rootRef}
      className="keep-dock"
      data-testid="keep-dock"
      data-side={dock.side}
      data-contained={contained ? '' : undefined}
      role="region"
      aria-label={t('keep.dock')}
      // The dock never runs below the screen: past this height its bubbles wrap into another column.
      // --keep-top is the dock's height; keep.css lifts it clear of a phone's status bar. `contained`
      // (a lesson's sample window) sits at the top of its window, which keep.css makes its frame.
      style={contained ? undefined : { '--keep-top': `${dock.top * 100}vh`, maxHeight: `calc(100vh - max(var(--keep-top), var(--keep-top-inset, 0px)) - ${BOTTOM_CLEARANCE}px)` }}
      {...pillDrag}
    >
      {!contained && <Grip dock={dock} rootRef={rootRef} onMove={onMove} />}
      {stacks.map(stack => (
        <Stack key={stack.key} stack={stack} expanded={stack.key === expandedKey} peeking={stack.key === peekKey}
          onPeek={on => setPeekKey(key => (on ? stack.key : (key === stack.key ? null : key)))}
          hushed={Boolean(expandedKey) && stack.key !== expandedKey}
          onExpand={onExpand} onOpen={onOpen} onRemove={onRemove} onCloseStack={onCloseStack} />
      ))}
    </div>
  );
}
