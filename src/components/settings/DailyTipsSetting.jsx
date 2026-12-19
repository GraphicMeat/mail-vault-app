import React from 'react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { getAccounts } from '../../stores/accountStore';
import { SettingRow } from '../ui/SettingRow';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { SettingsCard } from '../ui/SettingsForm';
import { DesktopNoticeCard } from './views/DesktopNoticeView';

/**
 * Settings > Mail's "Daily tips" switch (desktop: the phone has no tips). On
 * while the tips run: off once stopped or once the quiz is done; turning it on
 * again lets them carry on from the next tip. Turned on where accounts are
 * already set up and the tips never started (an install from before them),
 * it starts them now, as an added account does, so tip 1 comes tomorrow; with
 * no account yet the first account starts them.
 */
export function DailyTipsSetting() {
  const t = useT();
  const on = useSettingsStore((s) => s.tipMessages !== false && !s.tipsDone);
  if (import.meta.env.ARIA_PHONE) return <DesktopNoticeCard feature={t('tips.setting.label')} />;
  const toggle = () => {
    const s = useSettingsStore.getState();
    s.setTipMessages(!on);
    if (on) return;
    s.setTipsDone(false);
    if ((getAccounts() || []).length) s.noteAccountAdded();
  };
  return (
    <SettingsCard>
      <SettingRow label={t('tips.setting.label')} description={t('tips.setting.hint')}>
        <ToggleSwitch label={t('tips.setting.label')} active={on} onClick={toggle} testId="tips-setting-toggle" />
      </SettingRow>
    </SettingsCard>
  );
}
