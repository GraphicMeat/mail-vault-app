// WKWebView pans the visual viewport as well as shrinking it for the keyboard.
// Keep the application frame attached to the visible area without fighting zoom.
// While a hardware keyboard types, iOS draws its own bar (previous, next, done) over the foot of the
// page and reports nothing: the viewport stays full. So a text field in focus with no keyboard after
// KEYBOARD_MS means the bar. Android draws none.
const KEY_BAR = 62;
const KEYBOARD_MS = 600;
const types = (el) => !!el && (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true' || el.tagName === 'TEXTAREA'
  || (el.tagName === 'INPUT' && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test(el.type)));

export function watchPhoneViewport(viewport, root, { keyBar = /Android/.test(navigator.userAgent) ? 0 : KEY_BAR } = {}) {
  if (!viewport) return;
  let frame, settle;
  let typing = false;
  let width = root.clientWidth;
  // A fold (the screen switches) can leave WebKit reporting the previous keyboard's
  // geometry indefinitely. End editing, preserving the mounted draft.
  const resize = () => {
    const next = root.clientWidth;
    if (next !== width && root.hasAttribute('data-fold')) {
      width = next;
      const field = root.ownerDocument.activeElement;
      if (field?.closest('.compose-window')) field.blur();
    }
    update();
  };
  const revealFocus = () => {
    const field = root.ownerDocument.activeElement;
    const scroller = field?.closest('.compose-scroll');
    if (!scroller || !root.hasAttribute('data-phone-keyboard')) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const selection = root.ownerDocument.getSelection();
      const caret = field.isContentEditable && selection?.rangeCount && field.contains(selection.anchorNode)
        ? selection.getRangeAt(0).getBoundingClientRect() : null;
      const rect = caret?.height ? caret : field.getBoundingClientRect();
      const bounds = scroller.getBoundingClientRect();
      if (rect.top < bounds.top + 10 || rect.height > bounds.height) {
        scroller.scrollTop += rect.top - bounds.top - 10;
      } else if (rect.bottom > bounds.bottom - 10) {
        scroller.scrollTop += rect.bottom - bounds.bottom + 10;
      }
    });
  };
  const update = () => {
    if (viewport.scale !== 1 || viewport.height <= 0) return;
    const keyboard = root.clientHeight - viewport.height > 100;
    const bar = !keyboard && typing ? keyBar : 0;
    root.toggleAttribute('data-phone-keyboard', keyboard || bar > 0);
    root.toggleAttribute('data-key-bar', bar > 0);
    root.style.setProperty('--phone-height', viewport.height - bar + 'px');
    root.style.setProperty('--phone-top', Math.max(0, viewport.offsetTop) + 'px');
    if (keyboard || bar) revealFocus();
  };
  // Asked a moment after a field takes the focus, when a screen keyboard would have come up, and
  // right after one lets go, unless the next field has it by then.
  const focusMoved = (event) => {
    clearTimeout(settle);
    settle = setTimeout(() => {
      typing = types(root.ownerDocument.activeElement);
      update();
    }, event.type === 'focusin' ? KEYBOARD_MS : 50);
  };
  // Back from the background: the keyboard went and a pan ended while the page was
  // suspended, often with no viewport event after it. A stale pan or height
  // leaves the frame off screen, an empty screen.
  const visible = () => { if (!root.ownerDocument.hidden) update(); };
  update();
  root.ownerDocument.addEventListener('visibilitychange', visible);
  window.addEventListener('pageshow', update);
  window.addEventListener('resize', resize);
  root.addEventListener('focusin', revealFocus);
  root.addEventListener('focusin', focusMoved);
  root.addEventListener('focusout', focusMoved);
  // Each typed line too: WebKit scrolls the caret into the layout viewport, which the
  // keyboard does not shrink, so a new line can go on under the keyboard.
  root.addEventListener('input', revealFocus);
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  return () => {
    cancelAnimationFrame(frame);
    root.ownerDocument.removeEventListener('visibilitychange', visible);
    window.removeEventListener('pageshow', update);
    window.removeEventListener('resize', resize);
    clearTimeout(settle);
    root.removeEventListener('focusin', revealFocus);
    root.removeEventListener('focusin', focusMoved);
    root.removeEventListener('focusout', focusMoved);
    root.removeEventListener('input', revealFocus);
    root.removeAttribute('data-phone-keyboard');
    root.removeAttribute('data-key-bar');
    viewport.removeEventListener('resize', update);
    viewport.removeEventListener('scroll', update);
    root.style.removeProperty('--phone-height');
    root.style.removeProperty('--phone-top');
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
