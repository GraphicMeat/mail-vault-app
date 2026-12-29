// Taps of feedback for the phone: the official haptics plugin (`tauri-plugin-haptics`, MIT or
// Apache-2.0), reached through the global bridge like the camera (scanner.js; seam.test.js lists
// the commands). Fire and forget: every call returns nothing, never throws and never rejects, and
// without the shell (web, tests) it does nothing, so a caller neither awaits nor guards it.
//
// What ticks, and with what (the tasks that own each place call it):
//   selection  a crossing or a pick: swipe passing its commit point, wheel wedge changing, select
//              toggle, switches and pickers, and every other tap on a control (watchTapHaptics)
//   impact     light: pull past its trigger. medium: a swipe or long press committing, a shake heard. heavy: spare
//   notify     success: Undo, a send or bulk action done. error: a send or sign-in retry refused. warning: spare

const IMPACTS = ['light', 'medium', 'heavy'];
const NOTIFICATIONS = ['success', 'warning', 'error'];

function bridge() {
  return (typeof window !== 'undefined' && window.__TAURI__?.core?.invoke) || null;
}

// Every call, counted, so a tap's own tick (watchTapHaptics) can tell that the control it hit gave
// its own feedback and stay silent: one tap, one haptic.
let fired = 0;

/** Runs one plugin call, swallowing everything: a missing shell, a throw, a rejection. */
function fire(call) {
  fired += 1;
  const invoke = bridge();
  if (!invoke) return;
  try {
    Promise.resolve(call(invoke)).catch(() => {});
  } catch {
    /* no haptics engine: the tap is lost, nothing else */
  }
}

export const haptic = {
  /** A light tick for a crossing or a pick. */
  selection() {
    fire((invoke) => invoke('plugin:haptics|selection_feedback'));
  },
  /** A tap of weight `style` (`light`, `medium`, `heavy`; anything else is light). */
  impact(style = 'light') {
    const picked = IMPACTS.includes(style) ? style : 'light';
    fire((invoke) => invoke('plugin:haptics|impact_feedback', { style: picked }));
  },
  /** An outcome: `success`, `warning` or `error` (anything else is success). */
  notify(type = 'success') {
    const picked = NOTIFICATIONS.includes(type) ? type : 'success';
    fire((invoke) => invoke('plugin:haptics|notification_feedback', { type: picked }));
  },
};

// What a tap ticks for: anything the user presses. A role covers the desktop's settings controls
// the phone renders (switches, segments, menus) without a change to them.
const CONTROL = 'button, a[href], [role="button"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="checkbox"], [role="radio"]';

/**
 * One selection tick for every tap on a control anywhere on the page. Capture phase, passive; a
 * disabled control (or one in a disabled fieldset, or `aria-disabled="true"`) is silent. The tick
 * waits for the tap's own handlers, so a control that gives its own feedback (Undo's and a
 * send's notify, a picker's selection) is not ticked twice. Returns the function that stops it.
 */
export function watchTapHaptics() {
  if (typeof document === 'undefined') return () => {};
  const onClick = (e) => {
    const control = e.target?.closest?.(CONTROL);
    if (!control || control.matches(':disabled') || control.closest('[aria-disabled="true"]')) return;
    const before = fired;
    setTimeout(() => { if (fired === before) haptic.selection(); }, 0);
  };
  document.addEventListener('click', onClick, { capture: true, passive: true });
  return () => document.removeEventListener('click', onClick, { capture: true });
}
