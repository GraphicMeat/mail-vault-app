// The phone's Regular pages: desktop's Regular views (src/components/settings/views/RegularViews.jsx)
// over the phone's preferences and engine. Appearance: theme (with System), palette, text size and
// the app language (`mobile.settings.set`, loaded at once, as Settings > Language). Mail: new-mail
// notifications (asking the system first, settings/MailPreferences.jsx useNotificationSwitch), the
// system's sound and the send delay. No default mail app (the system chooses it) and no Backup (the
// phone keeps no vault). Each page ends with how much more Advanced has (`onEnableAdvanced`).
import React, { useState, useSyncExternalStore } from 'react';
import { MoreInAdvanced, RegularAppearanceView, RegularMailView } from '../../components/settings/views/RegularViews';
import { useMobileStore } from '../store.js';
import { useT, getMobileLocale, loadMobileLocale } from '../i18n.js';
import { daemonCall } from '../transport.js';
import { PALETTES, TEXT_SCALES, THEMES } from '../prefs.js';
import { MobileViewEnv, SaveFailed, useSavePrefs } from './MobileViewEnv.jsx';
import { useNotificationSwitch } from './MailPreferences.jsx';

const LIGHT_QUERY = '(prefers-color-scheme: light)';
const subscribeSystem = (onChange) => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(LIGHT_QUERY);
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
};
const systemLight = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && Boolean(window.matchMedia(LIGHT_QUERY)?.matches);

export function RegularAppearance({ onEnableAdvanced }) {
  const prefs = useMobileStore((s) => s.prefs);
  const [save, failed] = useSavePrefs();
  const light = useSyncExternalStore(subscribeSystem, systemLight, () => false);
  const [language, setLanguage] = useState(getMobileLocale());
  const pickLanguage = (code) => {
    setLanguage(code);
    // A failed write still switches this run; the next launch then follows the system.
    daemonCall('mobile.settings.set', { language: code }).catch(() => {});
    loadMobileLocale([code], code);
  };
  const drawn = prefs.theme === 'system' ? (light ? 'light' : 'dark') : prefs.theme;
  return (
    <MobileViewEnv>
      <RegularAppearanceView themes={THEMES} theme={prefs.theme} drawn={drawn} onTheme={(theme) => save({ theme })}
        palettes={PALETTES} palette={PALETTES.includes(prefs.palette) ? prefs.palette : 'indigo'} onPalette={(palette) => save({ palette })}
        scales={TEXT_SCALES} textScale={prefs.textScale} onTextScale={(textScale) => save({ textScale })}
        language={language} onLanguage={pickLanguage}>
        <SaveFailed failed={failed} />
        <MoreInAdvanced pageId="appearance" onEnable={onEnableAdvanced} phone />
      </RegularAppearanceView>
    </MobileViewEnv>
  );
}

export function RegularMail({ onEnableAdvanced }) {
  const t = useT();
  const prefs = useMobileStore((s) => s.prefs);
  const [save, failed] = useSavePrefs();
  const notifications = useNotificationSwitch();
  return (
    <MobileViewEnv>
      <RegularMailView
        notifications={{ label: t('mobile.settings.notifyToggle'), on: notifications.on, onChange: notifications.onNotifications, disabled: notifications.busy }}
        notice={notifications.notice}
        sound={notifications.on ? { kind: 'switch', on: prefs.notificationSound, onChange: (notificationSound) => save({ notificationSound }) } : null}
        sendDelay={prefs.sendDelay} onSendDelay={(sendDelay) => save({ sendDelay })} sendDelayHint={t('mobile.prefs.sendDelayHint')}>
        <SaveFailed failed={failed} />
        <MoreInAdvanced pageId="mail-preferences" onEnable={onEnableAdvanced} phone />
      </RegularMailView>
    </MobileViewEnv>
  );
}
