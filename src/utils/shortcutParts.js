const SYMBOLS = { Meta: '\u2318', Ctrl: '\u2303', Alt: '\u2325', Shift: '\u21E7' };

export const isMac = () => typeof navigator !== 'undefined'
  && !!(navigator.platform?.startsWith('Mac') || navigator.userAgent?.includes('Mac'));

/** The parts as this computer's keyboard names them: Mac symbols, or Ctrl, Alt and Shift, with
 *  Ctrl for Meta (useKeyboardShortcuts reads it so off a Mac). */
export function shortcutKeys(binding) {
  const mac = isMac();
  return shortcutParts(binding).map(part => (mac ? SYMBOLS[part] || part : part === 'Meta' ? 'Ctrl' : part));
}

/** A text that names Mac keys ("press \u2318Z"), for this computer's keyboard ("press Ctrl+Z"). */
export const shortcutText = text => (isMac() || typeof text !== 'string' ? text : text.replaceAll('\u2318', 'Ctrl+'));

/**
 * Split a "Meta+P" style binding into its parts for display. The hook's
 * encoder names Shift only for named keys, so a capital letter after a
 * modifier means Shift was held: show it, or Cmd+Shift+P reads as Cmd+P.
 */
export function shortcutParts(binding) {
  const parts = binding.split('+');
  const last = parts[parts.length - 1];
  if (parts.length > 1 && /^\p{Lu}$/u.test(last)) parts.splice(parts.length - 1, 0, 'Shift');
  return parts;
}
