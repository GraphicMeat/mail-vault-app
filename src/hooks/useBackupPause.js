import { useBackupStore } from '../stores/backupStore';
import { useSettingsStore, hasPremiumAccess } from '../stores/settingsStore';
import { tErr, useT } from '../i18n/index.js';
import { formatDateTime } from '../utils/dateFormat';

/// Why the account's backup is paused at a download limit and when MailVault
/// tries again, or null when it is not paused. A backup nobody scheduled does
/// not go on by itself, and a run at work is not paused: the state still says
/// `limit` until that run ends.
export function useBackupPause(accountId) {
  const t = useT();
  const state = useSettingsStore(s => s.backupState?.[accountId]);
  const scheduled = useSettingsStore(s => hasPremiumAccess(s.billingProfile)
    && !!(s.backupGlobalEnabled || s.backupSchedules?.[accountId]?.enabled));
  const nextTry = useBackupStore(s => s.nativeStatus?.queue?.find(i => i.accountId === accountId && i.hold)?.notBefore);
  const running = useBackupStore(s => !!s.activeBackup?.active && !s.activeBackup.done && s.activeBackup.accountId === accountId);
  if (state?.lastStatus !== 'limit' || running) return null;

  const why = state.lastError ? tErr(state.lastError) : t('sidebar.backupPausedAtDailyLimit');
  if (!scheduled) return `${why} ${t('settings.backup.account.pausedRunAgain')}`;
  if (!nextTry) return why;
  return nextTry > Date.now() ? `${why} ${t('settings.backup.account.pausedNextTry', { time: formatDateTime(nextTry) })}`
    : t('settings.backup.account.pausedOver');
}
