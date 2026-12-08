// A group's icon: one emoji. Pure, so the Groups page (a view the phone can mount) and the store
// share one rule.
const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const graphemes = text => (segmenter ? [...segmenter.segment(text)].map(part => part.segment) : [...text]);

// Pictographs, flags (a pair of regional indicators) and keycaps (`1️⃣`: a digit, not a pictograph,
// followed by U+20E3).
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;

/** The first user-perceived character of `text` ('' for none). */
export const firstGrapheme = text => graphemes(String(text ?? ''))[0] ?? '';

/** Whether `text` is exactly one emoji. */
export function isEmojiGrapheme(text) {
  if (typeof text !== 'string' || !text || text.length > 16) return false;
  const parts = graphemes(text);
  return parts.length === 1 && EMOJI.test(parts[0]);
}

/** A group icon: exactly one emoji, at most 16 UTF-16 units; null for anything else. */
export function normalizeGroupIcon(raw) {
  if (typeof raw !== 'string') return null;
  const icon = raw.trim();
  return isEmojiGrapheme(icon) ? icon : null;
}
