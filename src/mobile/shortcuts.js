// Desktop's keyboard shortcuts (hooks/useKeyboardShortcuts.js, the bindings in
// utils/defaultShortcuts.js) on the phone, for an iPad or phone with a keyboard. The same keys:
// single keys, two-key sequences ("g i", within 1.5 s) and combos ("Meta+,"; Ctrl counts as Meta).
// Nothing fires while typing in a field, Escape aside. App.jsx runs the list and app actions and
// hands the reader's to the open Viewer (`mv-shortcut` event).
import { useEffect, useRef } from 'react';
import { DEFAULT_SHORTCUTS } from '../utils/defaultShortcuts.js';

/** The actions the phone runs (desktop's archive and undo have no phone counterpart yet). */
export const PHONE_SHORTCUTS = Object.freeze([
  'nextEmail', 'prevEmail', 'goToInbox', 'goToSent', 'goToDrafts',
  'reply', 'replyAll', 'forward', 'toggleStar', 'delete', 'moveToFolder', 'snooze', 'compose',
  'escape', 'focusSearch', 'showShortcuts', 'openSettings',
]);

/** The reader's own actions: the open Viewer runs these. */
export const READER_SHORTCUTS = Object.freeze(['reply', 'replyAll', 'forward', 'toggleStar', 'delete', 'moveToFolder', 'snooze']);

const SEQUENCE_MS = 1500;

function keyString(e) {
  const parts = [];
  if (e.metaKey || e.ctrlKey) parts.push('Meta');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey && e.key.length > 1) parts.push('Shift');
  parts.push(e.key === ' ' ? 'Space' : e.key);
  return parts.join('+');
}

/** A matcher over key events: each call answers the action the key completes, or null. */
export function shortcutMatcher(now = () => Date.now(), bindings = DEFAULT_SHORTCUTS) {
  const map = new Map();
  const prefixes = new Set();
  for (const action of PHONE_SHORTCUTS) {
    const b = bindings[action];
    if (!b) continue;
    map.set(b, action);
    const parts = b.split(' ');
    if (parts.length > 1) prefixes.add(parts[0]);
  }
  let pending = null; // { key, at }
  return (e) => {
    const k = keyString(e);
    if (pending && now() - pending.at <= SEQUENCE_MS) {
      const seq = `${pending.key} ${k}`;
      pending = null;
      if (map.has(seq)) return map.get(seq);
    }
    pending = null;
    if (prefixes.has(k)) {
      pending = { key: k, at: now() };
      return null;
    }
    return map.get(k) ?? null;
  };
}

const typing = (el) => {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
};

/** Calls `onAction(action)` for each shortcut typed on the page. */
export function useShortcuts(onAction) {
  const handler = useRef(onAction);
  handler.current = onAction;
  useEffect(() => {
    const match = shortcutMatcher();
    const onKey = (e) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (typing(e.target) && e.key !== 'Escape') return;
      const action = match(e);
      if (!action) return;
      if (action !== 'escape') e.preventDefault();
      handler.current?.(action);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
}
