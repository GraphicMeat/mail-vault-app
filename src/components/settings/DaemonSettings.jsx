import React, { useEffect, useState } from 'react';
import { isDaemonAvailable, getDaemonStatus } from '../../services/daemonClient';
import {
  Server, CheckCircle2, XCircle, Loader,
} from 'lucide-react';
import { getLocale, useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { PendingActionsSettings } from './PendingActionsSettings';
import { DaemonAlwaysOn } from './DaemonAlwaysOn';
import { DesktopNoticeCard } from './views/DesktopNoticeView';
import { SettingsPageLayout } from '../ui/SettingsForm';

// The phone's engine runs in the app: there is no helper to report on, and its action queue is its
// own (mobile.actions.*), not the desktop helper's.
export function DaemonSettings(props) {
  const t = useT();
  if (!import.meta.env.ARIA_PHONE) return <HelperSettings {...props} />;
  return <SettingsPageLayout><DesktopNoticeCard feature={t('settings.pendingActions.title')} /></SettingsPageLayout>;
}

function HelperSettings({ initialSection = null } = {}) {
  const t = useT();
  const alwaysOn = useSettingsStore((s) => s.daemonAlwaysOn);
  const isDemo = typeof window !== 'undefined' && !!window.__MAILVAULT_DEMO__;
  const [status, setStatus] = useState(null);
  const [checking, setChecking] = useState(false);
  const [connected, setConnected] = useState(null);

  const [tested, setTested] = useState(null); // when the button last asked

  const checkConnection = async (event) => {
    setChecking(true);
    setTested(null);
    try {
      const ok = await isDaemonAvailable();
      setConnected(ok);
      if (ok) {
        const s = await getDaemonStatus();
        setStatus(s);
      }
    } catch {
      setConnected(false);
    }
    if (event) setTested(new Date());
    setChecking(false);
  };

  useEffect(() => { checkConnection(); }, []);

  const state = t(connected ? 'settings.daemon.helperConnected' : 'settings.daemon.helperRunning');

  return (
    <SettingsPageLayout>
      {/* Connection Status */}
      <div className="settings-section">
        <div className="flex items-center gap-3 mb-4">
          <div className={`w-10 h-10 rounded-full flex items-center justify-center ${connected ? 'bg-mail-success-tint' : connected === false ? 'bg-mail-danger-tint' : 'bg-mail-accent/10'}`}>
            {checking ? (
              <Loader size={20} className="text-mail-accent-text animate-spin" />
            ) : connected ? (
              <CheckCircle2 size={20} className="text-mail-success" />
            ) : connected === false ? (
              <XCircle size={20} className="text-mail-danger" />
            ) : (
              <Server size={20} className="text-mail-accent-text" />
            )}
          </div>
          <div>
            <h3 className="text-sm font-semibold text-mail-text">
              {isDemo ? t('settings.daemon.demoActive') : checking ? t('settings.daemon.checking') : connected == null ? t('settings.daemon.backgroundHelper') : state}
            </h3>
            {status && (
              <p className="text-xs text-mail-text-muted">
                {isDemo ? `${status.version} · ${status.data_dir}` : t('settings.daemon.versionAndDataDir', { version: status.version, dataDir: status.data_dir })}
              </p>
            )}
          </div>
        </div>

        {connected === false && !isDemo && (
          <p className="text-xs text-mail-text-muted mb-3">
            {t('settings.daemon.backgroundHelperNotCurrentlyReachable')}
          </p>
        )}

        <button
          onClick={checkConnection}
          disabled={checking}
          className="text-xs font-medium text-mail-accent-text hover:text-mail-accent/80 disabled:opacity-50 transition-colors"
        >
          {isDemo ? t('settings.daemon.demoCheck') : checking ? t('settings.daemon.checking') : t('settings.daemon.testConnection')}
        </button>
        {/* Said each time: a second test that finds the same answer looks like no test otherwise. */}
        {tested && !isDemo && (
          <p role="status" className="mt-2 text-xs text-mail-text-muted">
            {state}. {t('settings.daemon.lastChecked', { time: tested.toLocaleTimeString(getLocale(), { timeStyle: 'medium' }) })}
          </p>
        )}
      </div>

      {/* Keep running in the background */}
      {!isDemo && <DaemonAlwaysOn />}

      {/* What the helper still owes the server. */}
      {!isDemo && <PendingActionsSettings focus={initialSection === 'pending-actions'} />}

      {/* About */}
      <div className="text-xs text-mail-text-muted space-y-1">
        {isDemo ? <><p>{t('settings.daemon.demoAboutTab')}</p><p>{t('settings.daemon.demoAboutNoHelper')}</p></> : <><p>{t('settings.daemon.backgroundHelperLightweightProcessHandles')}</p><p>{t(alwaysOn ? 'settings.daemon.alwaysOn.aboutRunsAtLogin' : 'settings.daemon.startsAutomaticallyWhenOpenMailvault')}</p></>}
      </div>
    </SettingsPageLayout>
  );
}
