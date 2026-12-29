import { AXIS_SLOP } from '../mobile/gestures/recognizers.js';
import { takesTyping as types } from '../utils/typingField';

// WKWebView pans the visual viewport as well as shrinking it for the keyboard.
// Keep the application frame attached to the visible area without fighting zoom.
// While a hardware keyboard types, iOS draws its own bar (previous, next, done) over the foot of the
// page and reports nothing: the viewport stays full. So a text field with no keyboard KEYBOARD_MS
// after a tap in it means the bar, and so does one in focus once a key was pressed with no keyboard
// on screen (`data-hardware-keys`), or the shell saw the bar itself (`mv-key-bar`,
// MvNativePlugin.swift): with such a keyboard a field only a script focused brings the bar too,
// without one it brings nothing.
// Android draws none.
const KEY_BAR = 62;
const KEYBOARD_MS = 600;
// How long a keyboard may take to go once no field has the focus. Later WebKit's numbers are left
// over: after a fold or a turn it can keep the old height and pan for good.
const GONE_MS = 700;
// How long a pan must rest before it is taken back.
const PAN_MS = 150;
// What ends at the keyboard (phone.css, workspace.css): a field in it needs no pan. Nor does the search
// field at the top of a panel at its button, which stays inside the visible part (useViewportShift).
const FRAMES = '#root, .compose-window, .settings-window, .compact-drawer, .filter-dialog, .mail-dialog, .review-sheet, .desk-sheet, '
  + '.sender-panel, .email-selector-panel, .folder-tabs-panel, .sidebar-account-chooser';
// A mail or a preview types in a frame of its own.
const writes = (el) => types(el) || el?.tagName === 'IFRAME';

const scrolls = (el) => el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY);

/** The nearest box around `node` that scrolls. */
function scrollerAround(node) {
  for (let el = node.parentElement; el; el = el.parentElement) if (scrolls(el)) return el;
  return null;
}

/** What scrolls to bring `field` into view: the letter's own box, else the nearest one around it. */
const scrollerOf = (field) => field.closest('.compose-scroll') ?? scrollerAround(field);

export function watchPhoneViewport(viewport, root, { keyBar = /Android/.test(navigator.userAgent) ? 0 : KEY_BAR } = {}) {
  if (!viewport) return;
  let frame, settle, gone, rest, strand;
  let typing = false;
  let tapped = null; // where the last finger went down, or what the screen keyboard typed in
  // The field `unstrand` holds the focus in, until a finger takes it over.
  let held = null;
  // Watches for the field to leave the page while it types: no event says so.
  let left;
  // The last text field let go, and the keyboard had its time to leave.
  let idle = false;
  let width = root.clientWidth;
  // A finger scrolled since the last key, focus or keyboard: the caret stays where that left it.
  let scrolled = false;
  // A fold (the screen switches) can leave WebKit reporting the previous keyboard's
  // geometry indefinitely. End editing: the field keeps its text.
  // iOS leaves the bar of a hardware keyboard on screen when the field lets go in the middle of a
  // turn; taking the focus and letting it go again once the turn is over puts it away.
  const unstrand = (field) => {
    clearTimeout(strand);
    strand = setTimeout(() => {
      const doc = root.ownerDocument;
      if (writes(doc.activeElement)) return;
      let stand; // its letter closed meanwhile: a field of our own
      if (!field.isConnected) {
        field = stand = doc.createElement('input');
        stand.style.cssText = 'position:fixed;top:0;opacity:0;pointer-events:none';
        doc.body.append(stand);
      }
      held = field;
      field.focus({ preventScroll: true });
      strand = setTimeout(() => { held?.blur(); held = null; stand?.remove(); }, 60);
    }, GONE_MS);
  };
  const resize = () => {
    scrolled = false;
    const next = root.clientWidth;
    if (next !== width && root.hasAttribute('data-fold')) {
      width = next;
      const field = root.ownerDocument.activeElement;
      if (types(field)) {
        const bar = root.hasAttribute('data-key-bar');
        field.blur();
        if (bar) unstrand(field);
      }
    }
    update();
  };
  const revealFocus = () => {
    const field = root.ownerDocument.activeElement;
    const scroller = types(field) && scrollerOf(field);
    if (!scroller || !root.hasAttribute('data-phone-keyboard')) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const selection = root.ownerDocument.getSelection();
      const line = selection?.rangeCount && field.contains(selection.anchorNode) && field !== selection.anchorNode
        && field.getAttribute('contenteditable') === 'true' ? selection.anchorNode : null;
      const caret = line && selection.getRangeAt(0).getBoundingClientRect();
      // In an empty line the caret has no box: the line has.
      const shown = caret?.height ? selection.getRangeAt(0)
        : line?.nodeType === Node.ELEMENT_NODE ? line : line?.parentElement ?? field;
      // What Find folder finds is under it, so it goes to the top.
      const finds = field.closest('.sidebar-find-row');
      // The letter's formatting bar stays at the top of its box, over the text; so does the drawer's
      // header on a low screen.
      const bar = finds ? scroller.querySelector('.sidebar-header') : line && scroller.querySelector('[data-testid="editor-toolbar"]');
      // The box itself can lie under the keyboard, in a page that scrolls too.
      for (let el = scroller; el; el = scrollerAround(el)) {
        const own = el === scroller;
        const rect = shown.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const top = Math.max(box.top, viewport.offsetTop) + (own && bar && getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0);
        const bottom = Math.min(box.bottom, viewport.offsetTop + viewport.height);
        if ((own && finds) || rect.top < top + 10 || rect.height > bottom - top) {
          el.scrollTop += rect.top - top - 10;
        } else if (rect.bottom > bottom - 10) {
          el.scrollTop += rect.bottom - bottom + 10;
        }
      }
    });
  };
  const typed = () => { scrolled = false; revealFocus(); };
  // Asked at every change, as a field that leaves the page with its letter says no goodbye.
  const awaitGone = () => {
    if (idle || gone || writes(root.ownerDocument.activeElement)) return;
    gone = setTimeout(() => {
      gone = 0;
      idle = !writes(root.ownerDocument.activeElement);
      update();
    }, GONE_MS);
  };
  const setTyping = (field) => {
    typing = types(field);
    left?.disconnect();
    left = null;
    if (!typing) return;
    left = new MutationObserver(() => {
      if (field.isConnected) return;
      left?.disconnect();
      clearTimeout(settle);
      settle = setTimeout(settled, 50);
    });
    left.observe(root, { childList: true, subtree: true });
  };
  const settled = () => {
    setTyping(root.ownerDocument.activeElement);
    update();
  };
  const update = () => {
    awaitGone();
    if (typing && !types(root.ownerDocument.activeElement)) setTyping(null);
    const full = root.clientHeight;
    // Unfolded with the screen keyboard up, WebKit reports no height at all from then on.
    // Nor does a height missing that is too low for a keyboard count while no field types: the bar's,
    // left over, was an empty strip at the foot of the screen.
    const stale = idle || (full - viewport.height <= 100 && !types(root.ownerDocument.activeElement));
    const height = stale && full ? full : viewport.height;
    if (viewport.scale !== 1 || height <= 0) return;
    const keyboard = full - height > 100;
    const field = root.ownerDocument.activeElement;
    if (keyboard) {
      // The field types: should a hardware keyboard take over, its bar follows.
      tapped = field;
      root.removeAttribute('data-hardware-keys');
    }
    const session = root.hasAttribute('data-hardware-keys') || (!!tapped && (field.contains(tapped) || [...(field.labels ?? [])].some((l) => l.contains(tapped))));
    const bar = !keyboard && typing && session ? keyBar : 0;
    if (root.hasAttribute('data-phone-keyboard') !== (keyboard || bar > 0)) scrolled = false;
    root.toggleAttribute('data-phone-keyboard', keyboard || bar > 0);
    root.toggleAttribute('data-key-bar', bar > 0);
    // WebKit reports the bar at times: it is counted once.
    root.style.setProperty('--phone-height', Math.min(height, full ? full - bar : height - bar) + 'px');
    // It pans no further than what the keyboard hides.
    const pan = full ? Math.min(viewport.offsetTop, Math.max(0, full - height)) : viewport.offsetTop;
    root.style.setProperty('--phone-top', Math.max(0, pan) + 'px');
    // WebKit's pan under a finger, and the shell taking it back (FieldPan.swift), are changes too.
    if ((keyboard || bar) && !scrolled) revealFocus();
    clearTimeout(rest);
    if (viewport.offsetTop > 0) rest = setTimeout(takeBack, PAN_MS);
  };
  // The frame stands over the keyboard by itself, so WebKit's pan is not needed, and one it forgets
  // leaves a third of the screen empty. Kept only for a field that has a place of its own under the
  // keyboard, outside the frame.
  const takeBack = () => {
    if (viewport.scale !== 1 || !(viewport.offsetTop > 0)) return;
    const field = root.ownerDocument.activeElement;
    if (writes(field) && !field.closest('.compose-window')) {
      const pan = root.style.getPropertyValue('--phone-top');
      root.style.setProperty('--phone-top', '0px');
      const { top, bottom } = field.getBoundingClientRect();
      root.style.setProperty('--phone-top', pan);
      if (top < 0 || bottom > viewport.height) return;
    }
    window.scrollTo(0, 0);
  };
  // With the keyboard up WebKit pans the page for a finger on anything that does not scroll itself:
  // the whole app moved with a swipe and sprang back. A list at its end keeps the swipe by CSS
  // (phone.css). Not while panned: then only the pan shows the field.
  // ponytail: a mail's own frame is not heard here; a mail too short to scroll still pans the page.
  let finger = null;
  const landed = (event) => {
    const [touch] = event.touches;
    finger = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, off: false } : null;
  };
  const dragged = (event) => {
    const [first] = event.touches;
    if (finger && Math.abs(first.clientY - finger.y) >= AXIS_SLOP / 2) scrolled = true;
    if (!finger || event.touches.length !== 1 || !event.cancelable || event.defaultPrevented) return;
    if (!root.hasAttribute('data-phone-keyboard') || viewport.scale !== 1 || viewport.offsetTop > 0) return;
    const { target, touches: [touch] } = event;
    const down = Math.abs(touch.clientY - finger.y);
    // Before the slop, where WebKit's pan starts; less than this is a tap.
    if (down < AXIS_SLOP / 2 || down <= Math.abs(touch.clientX - finger.x)) return;
    if (types(target) || scrolls(target) || scrollerOf(target)) return;
    event.preventDefault();
    // A pan would have taken the press off the row under the finger.
    if (finger.off || down < AXIS_SLOP) return;
    finger.off = true;
    target.dispatchEvent(new (window.PointerEvent || Event)('pointercancel', { bubbles: true, pointerType: 'touch' }));
  };
  // Asked a moment after a field takes the focus, when a screen keyboard would have come up, and
  // right after one lets go, unless the next field has it by then.
  const focusMoved = (event) => {
    clearTimeout(settle);
    if (event.type === 'focusout' && event.target.contains(tapped)) tapped = null;
    if (event.type === 'focusin' && writes(event.target)) {
      // WebKit would pan the page to the field while the keyboard comes, and tells of the whole pan
      // at once: the page jumped, twice. The shell holds it still (FieldPan.swift).
      window.webkit?.messageHandlers?.mvFieldPan?.postMessage(!!event.target.closest(FRAMES));
      idle = false;
      clearTimeout(gone);
      gone = 0;
    }
    settle = setTimeout(settled, event.type === 'focusin' ? KEYBOARD_MS : 50);
  };
  // The field may have the focus already, from a script.
  const touched = (event) => {
    tapped = event.target;
    if (held?.contains(tapped)) held = null;
    if (!writes(root.ownerDocument.activeElement)) return;
    clearTimeout(settle);
    settle = setTimeout(settled, KEYBOARD_MS);
  };
  const hardware = () => {
    if (root.hasAttribute('data-hardware-keys') || root.clientHeight - viewport.height > 100) return;
    root.setAttribute('data-hardware-keys', '');
    settled();
  };
  const pressed = (event) => {
    if (!event.isComposing && !/^(Unidentified|Process|Escape)$/.test(event.key)) hardware();
  };
  // Back from the background: the keyboard went and a pan ended while the page was
  // suspended, often with no viewport event after it. A stale pan or height
  // leaves the frame off screen, an empty screen.
  const visible = () => { if (!root.ownerDocument.hidden) update(); };
  update();
  root.ownerDocument.addEventListener('visibilitychange', visible);
  window.addEventListener('pageshow', update);
  window.addEventListener('resize', resize);
  window.addEventListener('mv-key-bar', hardware);
  root.addEventListener('focusin', typed);
  root.addEventListener('focusin', focusMoved);
  root.addEventListener('focusout', focusMoved);
  root.addEventListener('pointerdown', touched, true);
  root.addEventListener('keydown', pressed, true);
  root.addEventListener('touchstart', landed, { passive: true });
  root.addEventListener('touchmove', dragged, { passive: false });
  // Each typed line too: WebKit scrolls the caret into the layout viewport, which the
  // keyboard does not shrink, so a new line can go on under the keyboard.
  root.addEventListener('input', typed);
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  return () => {
    cancelAnimationFrame(frame);
    root.ownerDocument.removeEventListener('visibilitychange', visible);
    window.removeEventListener('pageshow', update);
    window.removeEventListener('resize', resize);
    window.removeEventListener('mv-key-bar', hardware);
    clearTimeout(settle);
    clearTimeout(gone);
    clearTimeout(rest);
    clearTimeout(strand);
    left?.disconnect();
    root.removeEventListener('focusin', typed);
    root.removeEventListener('focusin', focusMoved);
    root.removeEventListener('focusout', focusMoved);
    root.removeEventListener('pointerdown', touched, true);
    root.removeEventListener('keydown', pressed, true);
    root.removeEventListener('touchstart', landed);
    root.removeEventListener('touchmove', dragged);
    root.removeEventListener('input', typed);
    root.removeAttribute('data-phone-keyboard');
    root.removeAttribute('data-key-bar');
    viewport.removeEventListener('resize', update);
    viewport.removeEventListener('scroll', update);
    root.style.removeProperty('--phone-height');
    root.style.removeProperty('--phone-top');
  };
}

/** Sends `win` another resize when its size changes after the event: unfolding while typing, WebKit
 *  fires it with the folded width and gives the open one later, in a visual viewport event alone or
 *  in none: then only the page's own box tells.
 *  Returns a stop. */
export function watchLateSize(win, root) {
  const size = () => `${win.innerWidth}x${root.clientHeight}`;
  let told = size();
  const heard = () => { told = size(); };
  const late = () => { if (size() !== told) win.dispatchEvent(new Event('resize')); };
  win.addEventListener('resize', heard);
  win.visualViewport?.addEventListener('resize', late);
  win.visualViewport?.addEventListener('scroll', late);
  const box = win.ResizeObserver && new win.ResizeObserver(late);
  box?.observe(root);
  return () => {
    win.removeEventListener('resize', heard);
    win.visualViewport?.removeEventListener('resize', late);
    win.visualViewport?.removeEventListener('scroll', late);
    box?.disconnect();
  };
}

/** The side the camera is on, from the screen's rotation in degrees: `left`, `right`, or `''`
 *  upright. iOS reports the same safe area on both long sides in landscape; only this one
 *  needs it. */
export function cameraSide(angle) {
  const a = ((Number(angle) % 360) + 360) % 360;
  return a === 90 ? 'left' : a === 270 ? 'right' : '';
}

/** Keeps `root`'s `data-camera` in step with the rotation. Returns a stop. */
export function watchCameraSide(win, root) {
  const update = () => {
    const angle = win.screen?.orientation?.angle ?? win.orientation ?? 0;
    const side = cameraSide(angle);
    if (side) root.dataset.camera = side;
    else delete root.dataset.camera;
  };
  update();
  win.addEventListener('orientationchange', update);
  win.screen?.orientation?.addEventListener?.('change', update);
  win.addEventListener('resize', update);
  return () => {
    win.removeEventListener('orientationchange', update);
    win.screen?.orientation?.removeEventListener?.('change', update);
    win.removeEventListener('resize', update);
  };
}
