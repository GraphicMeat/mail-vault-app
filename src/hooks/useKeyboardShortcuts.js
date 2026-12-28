import { useEffect, useRef, useCallback } from 'react';
import { useSettingsStore } from '../stores/settingsStore';
import { useFocusStore } from '../stores/focusStore';
import { t } from '../i18n/index.js';
import { layerOpen } from '../utils/openLayer.js';

/**
 * Actions that should still fire when the user is focused on an
 * input / textarea / contenteditable element. Only Escape: anything bound to
 * a printable key (focusSearch = "/") would otherwise steal that character
 * from every text field, including the compose editor.
 */
const ALLOWED_IN_INPUT = new Set(['escape']);

/**
 * What still runs while a compose window, a dialog or a sheet is open, wherever
 * the focus sits: the layer's own way out and the app's own windows. Everything
 * else acts on the mail behind it, which nobody can see being acted on.
 */
const ALLOWED_OVER_LAYER = new Set(['escape', 'showShortcuts', 'openSettings', 'togglePrivacyMode']);

/**
 * Returns true when the active element is a text-input control.
 */
function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  // A ticked box keeps the focus and takes no text.
  if (tag === 'INPUT') return el.type !== 'checkbox';
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return false;
}

/**
 * Normalise a KeyboardEvent into the string format used by the shortcuts config.
 * Modifier keys are prefixed in a fixed order: Meta+Ctrl+Alt+Shift+<key>
 */
export function eventToKeyString(e) {
  const parts = [];
  if (e.metaKey) parts.push(t('hook.useKeyboardShortcuts.meta'));
  if (e.ctrlKey) parts.push(t('hook.useKeyboardShortcuts.ctrl'));
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey && e.key.length > 1) parts.push(t('hook.useKeyboardShortcuts.shift')); // only explicit Shift for named keys

  let key = e.key;
  // Normalise common key names
  if (key === ' ') key = 'Space';

  parts.push(key);
  return parts.join('+');
}

const isMac = () => typeof navigator !== 'undefined'
  && (navigator.platform?.startsWith('Mac') || navigator.userAgent?.includes('Mac'));

/**
 * `keyStr` with Ctrl read as Meta, off a Mac only; null where that changes
 * nothing.
 */
function ctrlAsMeta(e, keyStr) {
  if (!e.ctrlKey || e.metaKey || isMac()) return null;
  const ctrl = t('hook.useKeyboardShortcuts.ctrl');
  return keyStr.replace(`${ctrl}+`, `${t('hook.useKeyboardShortcuts.meta')}+`);
}

/**
 * Build a lookup table from keybinding string -> action name.
 * Supports both single keys ("j") and multi-key sequences ("g i").
 *
 * For sequences like "g i", the map contains:
 *   "g" -> { _isPrefix: true }
 *   "g i" -> "goToInbox"
 */
function buildShortcutMap(shortcuts) {
  const map = {};
  for (const [action, keybinding] of Object.entries(shortcuts)) {
    if (!keybinding) continue;
    map[keybinding] = action;

    // If this is a multi-key sequence, register prefix entries
    const parts = keybinding.split(' ');
    if (parts.length > 1) {
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join(' ');
        if (!map[prefix] || map[prefix]._isPrefix) {
          map[prefix] = { _isPrefix: true };
        }
      }
    }
  }
  // Delete and Backspace delete too, as in every mail app, while `delete` is
  // bound at all and neither key is bound to something else. A text field
  // keeps both: typing targets never reach a non-Escape action.
  if (shortcuts.delete) {
    for (const key of ['Backspace', 'Delete']) if (!(key in map)) map[key] = 'delete';
  }
  return map;
}

const SEQUENCE_TIMEOUT = 500; // ms to wait for next key in a sequence

/**
 * React hook that listens for keyboard shortcuts and dispatches actions.
 *
 * @param {Object} actionHandlers - Map of action name -> callback function
 *   e.g. { compose: () => openModal(), reply: () => handleReply() }
 */
export function useKeyboardShortcuts(actionHandlers, { allowedActions = null } = {}) {
  const shortcuts = useSettingsStore((s) => s.keyboardShortcuts);
  const enabled = useSettingsStore((s) => s.keyboardShortcutsEnabled);
  // A focus lock covers the whole window. Compose behind it opens a window
  // nobody can see, under a dialog that traps Tab — so the app stands down.
  const locked = useFocusStore((s) => !!s.endsAt);

  // Keep handlers in a ref so the effect closure never goes stale
  const handlersRef = useRef(actionHandlers);
  handlersRef.current = actionHandlers;
  const allowedKey = allowedActions?.join('|') ?? null;

  const run = useCallback((e, action) => {
    const handler = handlersRef.current[action];
    if (!handler || (!ALLOWED_OVER_LAYER.has(action) && layerOpen())) return;
    e.preventDefault();
    handler();
  }, []);

  // Sequence tracking refs
  const sequenceRef = useRef('');      // current accumulated key sequence
  const sequenceTimerRef = useRef(null);

  const resetSequence = useCallback(() => {
    sequenceRef.current = '';
    if (sequenceTimerRef.current) {
      clearTimeout(sequenceTimerRef.current);
      sequenceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!enabled || locked) return;

    const allowed = allowedKey === null ? null : new Set(allowedKey.split('|'));
    const shortcutMap = buildShortcutMap(Object.fromEntries(Object.entries(shortcuts).filter(([action]) => !allowed || allowed.has(action))));

    const handleKeyDown = (e) => {
      if (e.defaultPrevented) return;
      // Ignore bare modifier presses
      if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return;

      const keyStr = eventToKeyString(e);
      const typing = isTypingTarget(e.target);

      // Build the candidate sequence string
      const candidate = sequenceRef.current
        ? `${sequenceRef.current} ${keyStr}`
        : keyStr;

      // Check if candidate is a prefix of a longer sequence
      const prefixEntry = shortcutMap[candidate];
      if (prefixEntry && prefixEntry._isPrefix && !typing) {
        // Start / continue sequence — wait for next key
        sequenceRef.current = candidate;
        if (sequenceTimerRef.current) clearTimeout(sequenceTimerRef.current);
        sequenceTimerRef.current = setTimeout(resetSequence, SEQUENCE_TIMEOUT);
        e.preventDefault();
        return;
      }

      // Check for an exact match (full sequence or single key). Off a Mac a
      // `Meta+` binding (Cmd+Z, Cmd+,) is reached with Ctrl, as every app there
      // does; a binding made with Ctrl itself still wins.
      const action = shortcutMap[candidate] ?? (!sequenceRef.current ? shortcutMap[ctrlAsMeta(e, keyStr)] : undefined);
      if (action && typeof action === 'string') {
        resetSequence();

        // Block most shortcuts when typing in an input
        if (typing && !ALLOWED_IN_INPUT.has(action)) return;

        run(e, action);
        return;
      }

      // No match on the accumulated sequence — try the key alone
      // (handles case where user presses an unrelated key mid-sequence)
      if (sequenceRef.current) {
        resetSequence();

        // Check single-key match
        const singlePrefix = shortcutMap[keyStr];
        if (singlePrefix && singlePrefix._isPrefix && !typing) {
          sequenceRef.current = keyStr;
          sequenceTimerRef.current = setTimeout(resetSequence, SEQUENCE_TIMEOUT);
          e.preventDefault();
          return;
        }

        const singleAction = shortcutMap[keyStr];
        if (singleAction && typeof singleAction === 'string') {
          if (typing && !ALLOWED_IN_INPUT.has(singleAction)) return;
          run(e, singleAction);
          return;
        }
      }

      // Nothing matched — reset
      resetSequence();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      resetSequence();
    };
  }, [shortcuts, enabled, locked, resetSequence, run, allowedKey]);
}
