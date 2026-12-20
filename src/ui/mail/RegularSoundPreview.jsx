import './sounds.css';
import React, { useState } from 'react';
import { Volume2 } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { previewNotificationSound } from '../../services/api';

// Regular settings exposes the same sound choice as Notifications.
export function RegularSoundPreview({ value }) {
  const t = useT();
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(null);
  async function preview() {
    setPlaying(true);
    setFailed(null);
    try {
      await previewNotificationSound(value);
    } catch {
      setFailed(value);
    } finally {
      setPlaying(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="mail-chime-button"
        disabled={playing || value === 'none'}
        aria-busy={playing}
        onClick={preview}
      >
        <Volume2 size={17} aria-hidden="true" />
        {t('settings.notifications.previewSound')}
      </button>
      {failed === value && (
        <p role="alert" className="text-sm text-mail-danger mt-2">
          {t('settings.notifications.soundPreviewFailed')}
        </p>
      )}
    </>
  );
}
