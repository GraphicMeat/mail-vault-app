import { MobileDefaultMail } from '../../../ui/mail/MobileDefaultMail';
import { RegularSoundPreview } from '../../../ui/mail/RegularSoundPreview';
// Desktop's Regular pages: the shared Regular views (settings/views/RegularViews.jsx) over the
// same stores and setters the full pages use, plus Regular Backup (desktop only: the phone keeps
// no vault). Each page ends with "N more in Advanced settings" (`onEnableAdvanced`).
import React from 'react';
import { Clock, HardDrive, Loader } from 'lucide-react';
import { useSettingsStore, hasPremiumAccess } from '../../../stores/settingsStore';
import { useThemeStore, PALETTES, THEME_CHOICES } from '../../../stores/themeStore';
import { useBackupStore } from '../../../stores/backupStore';
import { useAccountStore } from '../../../stores/accountStore';
import { backupScheduler } from '../../../services/backupScheduler';
import { setLocale, useT } from '../../../i18n/index.js';
import { TEXT_SCALES } from '../../../utils/appFont';
import { NOTIFICATION_SOUNDS, normalizeNotificationSound } from '../../../utils/notificationSounds';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { Button } from '../../ui/Button';
import { SettingsCard, SettingsPageLayout } from '../../ui/SettingsForm';
import { DesktopViewEnv } from '../DesktopViewEnv';
import { DefaultMailApp } from '../DefaultMailApp';
import { InterfaceSettings } from '../InterfaceSettings';
import { DailyTipsSetting } from '../DailyTipsSetting';
import MailStorageLocation from '../MailStorageLocation';
import { IS_APPSTORE_BUILD } from '../../../utils/buildFlags';
import { MoreInAdvanced, RegularAppearanceView, RegularMailView } from '../views/RegularViews';

export function RegularAppearance({ onEnableAdvanced }) {
  const { theme, themeMode, setTheme, palette, setPalette } = useThemeStore();
  const textScale = useSettingsStore(s => s.textScale);
  const setTextScale = useSettingsStore(s => s.setTextScale);
  const language = useSettingsStore(s => s.language);
  return (
    <DesktopViewEnv>
      <RegularAppearanceView themes={THEME_CHOICES} theme={themeMode} drawn={theme} onTheme={setTheme} palettes={PALETTES} palette={palette}
        onPalette={setPalette} scales={TEXT_SCALES} textScale={textScale} onTextScale={setTextScale}
        language={language} onLanguage={code => { setLocale(code).catch(() => {}); }}>
        <InterfaceSettings />
        <MoreInAdvanced pageId="appearance" onEnable={onEnableAdvanced} />
      </RegularAppearanceView>
    </DesktopViewEnv>
  );
}

export function RegularMail({ onEnableAdvanced }) {
  const t = useT();
  const notificationSettings = useSettingsStore(s => s.notificationSettings);
  const setNotificationEnabled = useSettingsStore(s => s.setNotificationEnabled);
  const setNotificationSound = useSettingsStore(s => s.setNotificationSound);
  const sendDelay = useSettingsStore(s => s.sendDelay);
  const setSendDelay = useSettingsStore(s => s.setSendDelay);
  // The named sounds play on macOS only, as on the full Notifications page.
  const supportsChime = import.meta.env.ARIA_PHONE || (typeof navigator !== 'undefined' && navigator.platform?.startsWith('Mac'));
  return (
    <DesktopViewEnv>
      <RegularMailView
        notifications={{ label: t(import.meta.env.ARIA_PHONE ? 'mobile.settings.notifyToggle' : 'settings.notifications.enableDesktopNotifications'), on: notificationSettings.enabled, onChange: setNotificationEnabled }}
        sound={supportsChime && notificationSettings.enabled ? {
          kind: 'choice', value: normalizeNotificationSound(notificationSettings.sound), preview: <RegularSoundPreview value={normalizeNotificationSound(notificationSettings.sound)} />, sounds: NOTIFICATION_SOUNDS, onChange: setNotificationSound,
        } : null}
        sendDelay={sendDelay} onSendDelay={setSendDelay}
        defaultMailApp={import.meta.env.ARIA_PHONE ? <MobileDefaultMail /> : <DefaultMailApp />} dailyTips={<DailyTipsSetting />}>
        <MoreInAdvanced pageId="mail-preferences" onEnable={onEnableAdvanced} />
      </RegularMailView>
    </DesktopViewEnv>
  );
}

/** Regular Backup: automatic backup on or off, where mail is stored, and Back up now. */
export function RegularBackup({ onEnableAdvanced, onUpgrade }) {
  const t = useT();
  const accounts = useAccountStore(s => s.accounts);
  const hiddenAccounts = useSettingsStore(s => s.hiddenAccounts);
  const getOrderedAccounts = useSettingsStore(s => s.getOrderedAccounts);
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const enabled = useSettingsStore(s => s.backupGlobalEnabled);
  const setEnabled = useSettingsStore(s => s.setBackupGlobalEnabled);
  const activeBackup = useBackupStore(s => s.activeBackup);
  const queue = useBackupStore(s => s.queue);
  const isPaidUser = hasPremiumAccess(billingProfile);
  const visible = getOrderedAccounts(accounts || []).filter(a => !hiddenAccounts?.[a.id]);
  const running = !!activeBackup?.active;
  return (
    <DesktopViewEnv>
      <SettingsPageLayout className="regular-settings">
        <SettingsCard>
          <div className="flex items-center justify-between gap-4">
            <div>
              <h4 className="font-semibold text-mail-text flex items-center gap-2">
                <Clock size={18} className="text-mail-accent-text" aria-hidden="true" />
                {t('settings.backup.schedule.automaticBackup')}
              </h4>
              <p className="text-xs text-mail-text-muted mt-0.5">{t('settings.backup.schedule.backupsRunAutomaticallyWhenApp')}</p>
            </div>
            {/* Free: the switch reads off because nothing runs, as on the full Schedule page. */}
            <ToggleSwitch label={t('settings.backup.schedule.automaticBackup')} active={isPaidUser && enabled}
              onClick={isPaidUser ? () => setEnabled(!enabled) : undefined} disabled={!isPaidUser} />
          </div>
          {!isPaidUser && onUpgrade && <Button variant="link" size="sm" onClick={onUpgrade}>{t('common.premiumFeature')}</Button>}
          <Button variant="accentTint" fullWidth className="mt-3" data-testid="regular-backup-now" disabled={running || queue.length > 0 || !visible.length}
            onClick={() => { for (const account of visible) backupScheduler.triggerManualBackup(account.id); }}>
            {running ? <Loader size={16} className="animate-spin" aria-hidden="true" /> : <HardDrive size={16} aria-hidden="true" />}
            {running ? t('settings.backup.schedule.backupProgress') : t('settings.backup.schedule.backUpAllAccountsNow')}
          </Button>
        </SettingsCard>
        <MailStorageLocation readOnly={IS_APPSTORE_BUILD} />
        <MoreInAdvanced pageId="backup" onEnable={onEnableAdvanced} />
      </SettingsPageLayout>
    </DesktopViewEnv>
  );
}
