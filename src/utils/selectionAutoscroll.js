// Scrolling the pane while text is selected in a mail (no imports, like emailIframeAutoSize.js).
//
// A mail's frame is as tall as its document and locked, so the pane around it does the scrolling,
// and a selection dragged inside the frame does not move a pane outside it.
//
// Mouse: the frame gets the moves of a held button wherever the pointer is, and `mouseup` ends it.
// Touch: the system drags the handles and the page sees only the selection change, none for a finger
// that rests, and not where it is or that it lifted. The iPhone app tells that (`mv-finger`,
// FingerWatch.swift): the pane scrolls by the finger until the lift. Elsewhere the end that moved
// stands for the finger, and each change scrolls for a moment only.
const MOUSE_ZONE = 16;
const TOUCH_ZONE = 48;
const CARET_ZONE = 72; // the text can end a paragraph gap above the finger
const BACK = 24; // a line: less is the end settling on another line under a resting finger
const HANDLE = 28; // a line and its handle stay in sight
const MAX_PAST = 120; // an end farther out than this is not under a finger (Select All)
const TOUCH_HOLD_MS = 200;
const [SLOWEST, FASTEST] = [120, 900]; // px/s

let finger; // { x, y } in the page, null when none is down; undefined where the app does not say
let follow = null; // scrolls by the finger, in the mail whose handle it drags
const selected = (doc) => doc?.getSelection?.()?.isCollapsed === false;

const onFinger = (e) => {
  if (!finger || !e.detail) follow = null;
  finger = e.detail;
  follow?.();
  // The app sends each move only when this one was wanted.
  if (finger && [...document.getElementsByTagName('iframe')].some((f) => selected(f.contentDocument))) e.preventDefault();
};

function findPane(iframe) {
  for (let el = iframe.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

const visible = (pane) => {
  const { top, bottom } = pane.getBoundingClientRect();
  return { top: Math.max(0, top), bottom: Math.min(window.innerHeight, bottom) };
};

/** How far `y` is into the zone at either end of the pane: negative at the top, 0 in between. */
function intoEdge(pane, y, zone) {
  const { top, bottom } = visible(pane);
  if (y > bottom - zone) return y - (bottom - zone);
  return Math.min(0, y - (top + zone));
}

const endsOf = (range) => [[range.startContainer, range.startOffset], [range.endContainer, range.endOffset]];
const same = (a, b) => a[0] === b[0] && a[1] === b[1];

/** The end of the selection that was moved, or null when it is another selection altogether. */
function movedEnd([start, end], [wasStart, wasEnd]) {
  if (same(start, wasStart)) return end;
  if (same(end, wasEnd)) return start;
  // One handle dragged past the other.
  if (same(end, wasStart)) return start;
  return same(start, wasEnd) ? end : null;
}

/** Watches one document of a mail frame; its listeners go with it. */
export function watchSelectionDrag(iframe, doc) {
  window.addEventListener('mv-finger', onFinger); // the same one each time: added once
  let touch = false;
  let held = false; // the mouse button
  let ends = null; // the selection as last seen, under touch
  let last = null; // where the moved end was: { start, y }
  let scroll = null; // { pane, x, y, zone, fixed, until, seen, time, carry }

  const selection = () => {
    const sel = doc.getSelection?.();
    return sel?.rangeCount && selected(doc) ? sel : null;
  };
  const toPage = (y) => iframe.getBoundingClientRect().top + y;

  // The text that came in under a resting pointer.
  const extend = ({ pane, x, y, fixed }) => {
    const { top, bottom } = visible(pane);
    const inset = touch ? HANDLE : 2;
    const at = Math.min(bottom - inset, Math.max(top + inset, y)) - iframe.getBoundingClientRect().top;
    const caret = doc.caretRangeFromPoint?.(Math.min(iframe.clientWidth - 1, Math.max(0, x)), at);
    const sel = selection();
    if (!caret || !sel) return;
    sel.setBaseAndExtent(...fixed, caret.startContainer, caret.startOffset);
  };

  const step = (now) => {
    const s = scroll;
    if (!s) return;
    if (now > s.until || (touch && finger === null) || iframe.contentDocument !== doc || !selection()) { scroll = null; return; }
    requestAnimationFrame(step);
    const top = s.pane.scrollTop;
    const elapsed = Math.min(50, now - s.time) / 1000;
    s.time = now;
    // A webview that scrolls the pane by itself is left to it.
    if (top !== s.seen) { s.seen = top; return; }
    const into = intoEdge(s.pane, s.y, s.zone);
    if (!into) { scroll = null; return; }
    // Whole pixels: WebKit drops the fraction of a scrollTop.
    s.carry += Math.sign(into) * Math.min(FASTEST, SLOWEST + Math.abs(into) * 8) * elapsed;
    const move = Math.trunc(s.carry);
    s.carry -= move;
    s.pane.scrollTop = top + move;
    s.seen = s.pane.scrollTop;
    if ((held || finger) && s.seen !== top) extend(s);
  };

  const scrollFor = (point) => {
    const pane = scroll?.pane || findPane(iframe);
    if (!pane || !intoEdge(pane, point.y, point.zone)) { scroll = null; return; }
    if (scroll) { Object.assign(scroll, point); return; }
    scroll = { pane, seen: pane.scrollTop, time: performance.now(), carry: 0, ...point };
    requestAnimationFrame(step);
  };

  const release = () => { held = false; scroll = null; };

  doc.addEventListener('pointerdown', (e) => {
    release();
    // Not `mousedown`: a tap sends one of those too.
    touch = e.pointerType !== 'mouse';
    held = !touch && e.button === 0;
  }, true);
  doc.addEventListener('mousemove', (e) => {
    if (!held) return;
    if (!(e.buttons & 1)) { release(); return; }
    const sel = selection();
    if (!sel) return;
    scrollFor({ x: e.clientX, y: toPage(e.clientY), zone: MOUSE_ZONE, fixed: [sel.anchorNode, sel.anchorOffset], until: Infinity });
  }, true);
  doc.addEventListener('mouseup', release, true);
  doc.addEventListener('dragstart', release, true);
  // Where the webview does report the lift. Not `touchcancel`: it can mark the start of a handle drag.
  doc.addEventListener('touchend', release, true);

  doc.addEventListener('selectionchange', () => {
    if (!touch) return;
    const range = selection()?.getRangeAt(0);
    const was = ends;
    ends = range ? endsOf(range) : null;
    if (was && ends && same(ends[0], was[0]) && same(ends[1], was[1])) return;
    const moved = was && ends && movedEnd(ends, was);
    if (!moved) { if (!finger) scroll = null; last = null; return; }
    const start = moved === ends[0];
    if (finger !== undefined) {
      if (!finger) return;
      const fixed = ends[start ? 1 : 0];
      follow = () => scrollFor({
        x: finger.x - iframe.getBoundingClientRect().left, y: finger.y, zone: TOUCH_ZONE, fixed, until: Infinity,
      });
      follow();
      return;
    }
    const caret = doc.createRange();
    caret.setStart(...moved);
    const box = caret.getClientRects()[0];
    if (!box) return;
    const y = toPage(start ? box.top : box.bottom);
    const pane = findPane(iframe);
    const into = pane ? intoEdge(pane, y, CARET_ZONE) : 0;
    const back = last?.start === start ? (last.y - y) * Math.sign(into) : 0; // on its way into the text again
    last = { start, y };
    if (back > BACK || Math.abs(into) > MAX_PAST) { scroll = null; return; }
    scrollFor({ y, zone: CARET_ZONE, until: performance.now() + TOUCH_HOLD_MS });
  });
}
