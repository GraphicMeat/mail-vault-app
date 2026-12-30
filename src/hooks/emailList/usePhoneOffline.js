import { useEffect, useState } from 'react';
import { daemonCall } from '../../mobile/transport';

/**
 * How much of the listed accounts' mail the phone holds, by the engine's own count (the one
 * Settings > Storage shows): `{ inVault, loaded, pct }`, the list meter's shape. The vault is the
 * desktop's; a phone that holds everything read "In your vault: 0". Null while unknown.
 * `stamp` asks again: the list just changed.
 */
export function usePhoneOffline({ enabled, accountIds, stamp }) {
  const [share, setShare] = useState(null);
  const ids = accountIds.join('|');
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    const ask = () => {
      if (document.hidden) return;
      daemonCall('mobile.offline.get').then(reply => {
        if (!alive) return;
        const rows = (reply?.accounts || []).filter(row => ids.split('|').includes(row.accountId));
        const total = rows.reduce((n, row) => n + (row.messages || 0), 0);
        const offline = rows.reduce((n, row) => n + (row.offline || 0), 0);
        setShare(total ? { inVault: offline, loaded: total, pct: Math.round((offline / total) * 100) } : null);
      }, () => { if (alive) setShare(null); });
    };
    ask();
    // Downloads go on while the list stands still.
    const timer = setInterval(ask, 30000);
    return () => { alive = false; clearInterval(timer); };
  }, [enabled, ids, stamp]);
  return share;
}
