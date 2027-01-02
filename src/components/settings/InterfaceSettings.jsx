import React from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useT } from '../../i18n/index.js';
import { SettingRow } from '../ui/SettingRow';
import { ToggleSwitch } from '../ui/ToggleSwitch';

/** Settings > Appearance > Colors: opens MailVault with the interface built with Blood. There only where this copy has it (a Mac). */
export function InterfaceSettings() {
  const t = useT();
  const [state, setState] = React.useState(null);
  const [error, setError] = React.useState(false);
  React.useEffect(() => {
    let gone = false;
    invoke('interface_state').then(s => { if (!gone) setState(s); }, () => {});
    return () => { gone = true; };
  }, []);
  if (!state?.available) return null;
  const change = async () => {
    setError(false);
    // MailVault restarts: no answer comes unless it failed.
    try { await invoke('interface_choose', { blood: !state.blood }); } catch { setError(true); }
  };
  return (
    <section className="settings-preference-group">
      <SettingRow label={t('settings.blood.title')} description={t('settings.blood.hint')}>
        <ToggleSwitch label={t('settings.blood.title')} testId="setting-blood" active={!!state.blood} onClick={change} />
      </SettingRow>
      {error && <p role="alert">{t('settings.blood.error')}</p>}
    </section>
  );
}
