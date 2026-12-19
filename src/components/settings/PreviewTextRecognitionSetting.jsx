import React from 'react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { textRecognitionAvailable } from '../../services/previewOcr';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { DesktopNoticeCard } from './views/DesktopNoticeView';

/**
 * Settings > Behavior > Attachments: "Recognize text in previews" (desktop
 * only: the phone previews in Quick Look, which selects text itself). Off by
 * default. The daemon recognizes text with Apple Vision or Windows OCR; Linux
 * has neither, so there the row says so and stays off.
 */
export function PreviewTextRecognitionSetting() {
  const t = useT();
  const on = useSettingsStore((s) => s.previewTextRecognition === true);
  const setOn = useSettingsStore((s) => s.setPreviewTextRecognition);
  if (import.meta.env.ARIA_PHONE) return <DesktopNoticeCard feature={t('settings.behavior.previewTextRecognition')} />;
  const available = textRecognitionAvailable();
  return (
    <div className="flex items-center justify-between py-2">
      <div>
        <div className="font-medium text-mail-text">{t('settings.behavior.previewTextRecognition')}</div>
        <div className="text-sm text-mail-text-muted">
          {t('settings.behavior.previewTextRecognitionDesc')}
        </div>
        {!available && (
          <div className="text-sm text-mail-text-muted">{t('settings.behavior.previewTextRecognitionUnavailable')}</div>
        )}
      </div>
      <ToggleSwitch
        label={t('settings.behavior.previewTextRecognition')} active={available && on} disabled={!available}
        onClick={() => setOn(!on)}
        testId="toggle-preview-text-recognition"
      />
    </div>
  );
}
