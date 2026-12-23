import { useEffect, useRef } from 'react';

/**
 * A message opened while Settings covers the page (an email unsubscribe, a `mailto:` from another
 * app) moves Settings to its bubble, unsaved edits and all, instead of opening unseen under it.
 * Settings opened from a message stays in front of that message.
 */
export function useComposeOverSettings({ composeWindows, settingsOpen, minimizeSettings }) {
  const top = composeWindows.reduce((id, w) => (w.minimized || w.detached ? id : Math.max(id, w.id)), 0);
  const before = useRef(top);
  useEffect(() => {
    const opened = top > before.current;
    before.current = top;
    if (opened && settingsOpen) minimizeSettings();
  }, [top]);
}
