import React from 'react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { textRecognitionAvailable } from '../../services/previewOcr';
import { ToggleSwitch } from '../ui/ToggleSwitch';

/**
 * Settings > Behavior > Attachments: "Recognize text in previews". Off by
 * default. The daemon recognizes text with Apple Vision or Windows OCR, the
 * iPhone engine with Apple Vision; Linux and Android have neither, so there the
 * row says so and stays off.
 */
export function PreviewTextRecognitionSetting() {
  const t = useT();
  const on = useSettingsStore((s) => s.previewTextRecognition === true);
  const setOn = useSettingsStore((s) => s.setPreviewTextRecognition);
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
