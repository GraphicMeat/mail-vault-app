// An account's avatar, the one drawing both apps use (desktop sidebar, rows, pickers, settings;
// the phone's switcher, rows and settings): its picture when it has one (`image`, a data URL the
// caller resolved: own pick, else Gravatar, none in privacy mode), else its initial on its
// colour. A picture that fails to load falls back to the initial. Pure: no store, so a settings
// view and the phone bundle can draw it. The box keeps the caller's class and style (its size and
// shape); the picture fills it, round. `children` follow the content (a status dot).
import React, { useState } from 'react';

const PICTURE = { width: '100%', height: '100%', objectFit: 'cover', borderRadius: '50%', display: 'block' };

export function AccountAvatar({ color, initial, image = null, className = '', style, children, ...rest }) {
  const [failed, setFailed] = useState(null);
  const shown = image && failed !== image ? image : null;
  return (
    <span className={className} style={{ backgroundColor: color, ...style }} data-account-picture={shown ? '' : undefined} {...rest}>
      {shown ? <img src={shown} alt="" draggable={false} style={PICTURE} onError={() => setFailed(shown)} /> : initial}
      {children}
    </span>
  );
}
