import React, { useEffect, useRef, useState } from 'react';
import { firstGrapheme, isEmojiGrapheme } from '../../../utils/groupIcon';
import { Button } from '../../ui/Button';
import { useT } from './viewContext';

/** The grid: what people name an inbox section after, twenty-four of them. */
export const COMMON_EMOJI = [
  '💼', '🏡', '🎓', '💰', '🛒', '✈️', '🎮', '❤️', '⚽', '🎨', '🧾', '🔒',
  '🏢', '👨‍👩‍👧', '📚', '🛠️', '🌍', '🎵', '📷', '🏥', '🚗', '🍽️', '⭐', '🔔',
];

/**
 * One emoji for a group: the grid, or any emoji typed or pasted (its first character; anything
 * that is not an emoji is refused with a line saying so). `onPick(emoji)` and `onClear()` (No icon)
 * each end with `onClose`, which the visible ✕ and Escape also call. The OS's own emoji panel is
 * the keyboard's: no button here opens it.
 */
export function EmojiPicker({ onPick, onClear, onClose }) {
  const t = useT();
  const [text, setText] = useState('');
  const [refused, setRefused] = useState(false);
  const input = useRef(null);
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  const typed = value => {
    setText('');
    if (!value.trim()) { setRefused(false); return; }
    const first = firstGrapheme(value.trim());
    if (isEmojiGrapheme(first)) { setRefused(false); onPick(first); } else setRefused(true);
  };
  return (
    <div className="groups-picker" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
      <div className="groups-picker-bar">
        <input ref={input} type="text" value={text} placeholder={t('settings.groups.emojiPlaceholder')}
          aria-label={t('settings.groups.emojiPlaceholder')} aria-invalid={refused || undefined}
          autoComplete="off" spellCheck={false} onChange={event => typed(event.target.value)} />
        <Button variant="secondary" size="sm" onClick={onClear}>{t('settings.groups.noIcon')}</Button>
        <Button variant="ghost" icon size="sm" aria-label={t('settings.groups.closePicker')} title={t('settings.groups.closePicker')} onClick={onClose}>
          <span aria-hidden="true">✕</span>
        </Button>
      </div>
      {refused && <p className="groups-picker-refused" role="status">{t('settings.groups.emojiNot')}</p>}
      <div role="group" aria-label={t('settings.groups.commonEmoji')} className="groups-picker-grid">
        {COMMON_EMOJI.map(emoji => <button key={emoji} type="button" aria-label={emoji} onClick={() => onPick(emoji)}>{emoji}</button>)}
      </div>
    </div>
  );
}
