import React, { useState } from 'react';
import { Mail } from 'lucide-react';
import { useT } from '../../i18n';
import { Button } from '../../components/ui/Button';
import { SettingsCard } from '../../components/ui/SettingsForm';

// Only the OS can change this preference. Never report success from a settings launch.
export function MobileDefaultMail() {
  const t = useT();
  const [unavailable, setUnavailable] = useState(false);
  const android = /Android/i.test(navigator.userAgent);
  async function openSettings() {
    try {
      await window.__TAURI__.core.invoke('mobile_default_mail_settings');
      setUnavailable(false);
    } catch {
      setUnavailable(true);
    }
  }
  return (
    <SettingsCard title={t('settings.behavior.defaultMail.title')} icon={Mail}>
      <p className="text-sm text-mail-text-muted mb-3">
        {t(android ? 'mobile.mailDefault.android' : 'mobile.mailDefault.apple')}
      </p>
      <Button size="touch" variant="subtle" onClick={openSettings}>
        {t('mobile.import.openSettings')}
      </Button>
      {unavailable && <p role="status">{t('mobile.mailDefault.unavailable')}</p>}
    </SettingsCard>
  );
}
