import { useEffect, useState } from 'react';
import { t } from '../../i18n/index.js';

export function useDmgWarning() {
  // Check if running from DMG and warn user
  const [dmgWarning, setDmgWarning] = useState(null);
  useEffect(() => {
    const invoke = window.__TAURI__?.core?.invoke;
    if (invoke) {
      invoke('check_running_from_dmg')
        .then(isFromDmg => {
          if (isFromDmg) {
            setDmgWarning(t('app.runningFromDiskImage'));
          }
        })
        .catch(e => console.warn('[App] Could not check DMG status:', e));
    }
  }, []);

  return { dmgWarning, setDmgWarning };
}
