import React, { useEffect, useState } from 'react';
import { normalizeHex } from '../../../utils/customPalette';

/**
 * A colour well and its hex field. The field commits a full six-digit code as it is typed, and a
 * three-digit one on leaving it; anything else goes back to the colour in use. `label` names the
 * pair on screen (the Custom palette editor); without it the two controls stand on their own
 * (a group's colour on the Groups page).
 */
export function ColorField({ label, value, onCommit, colorLabel, hexLabel }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = text => { const hex = normalizeHex(text); if (hex && hex !== value) onCommit(hex); };
  return (
    <div className="custom-palette-field">
      {label && <span className="custom-palette-field-label">{label}</span>}
      <input type="color" value={value} aria-label={colorLabel} onChange={event => onCommit(event.target.value.toLowerCase())} />
      <input type="text" value={draft} aria-label={hexLabel} spellCheck={false} autoComplete="off" maxLength={7}
        onChange={event => { setDraft(event.target.value); if (/^#?[0-9a-f]{6}$/i.test(event.target.value.trim())) commit(event.target.value); }}
        onBlur={() => { commit(draft); setDraft(value); }} />
    </div>
  );
}
