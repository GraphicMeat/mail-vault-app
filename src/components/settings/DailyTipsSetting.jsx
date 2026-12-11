import React from 'react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { SettingRow } from '../ui/SettingRow';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { SettingsCard } from '../ui/SettingsForm';

/**
 * Settings > Mail's "Daily tips" switch (desktop: the phone has no tips). On
 * while the tips run: off once stopped or once the quiz is done; turning it on
 * again lets them carry on from the next tip.
 */
export function DailyTipsSetting() {
  const t = useT();
  const on = useSettingsStore((s) => s.tipMessages !== false && !s.tipsDone);
  const toggle = () => {
    const s = useSettingsStore.getState();
    s.setTipMessages(!on);
    if (!on) s.setTipsDone(false);
  };
  return (
    <SettingsCard>
      <SettingRow label={t('tips.setting.label')} description={t('tips.setting.hint')}>
        <ToggleSwitch label={t('tips.setting.label')} active={on} onClick={toggle} testId="tips-setting-toggle" />
      </SettingRow>
    </SettingsCard>
  );
}
