import { Button } from '../ui/Button';
import React, { useState, useEffect, useCallback } from 'react';
import { useSettingsStore, getAccountInitial, getAccountColor, hasPremiumAccess } from '../../stores/settingsStore';
import { useBackupStore } from '../../stores/backupStore';
import { formatCount } from '../../utils/formatCount';
import { backupScheduler } from '../../services/backupScheduler';
import * as api from '../../services/api';
import { resolveServerAccount } from '../../services/authUtils';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { motion, AnimatePresence } from 'framer-motion';
import { formatDateTime } from '../../utils/dateFormat';
import { IS_APPSTORE_BUILD } from '../../utils/buildFlags';
import { usePremiumPriceBlurb } from '../../hooks/usePremiumPricing.js';
import BackupVerificationTree from './BackupVerificationTree';
import VaultGapRow from './VaultGapRow';
import { send } from '../../services/transport';
import {
  Clock,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Loader,
  Shield,
  HardDrive,
} from 'lucide-react';
import { decodeImapUtf7 } from '../../utils/imapUtf7';
import { t as tr, t, tErr, useT   } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { useAccountImage } from '../../hooks/useAccountImages';
import { AccountAvatar } from '../ui/AccountAvatar';

function formatRelativeTime(timestamp) {
  if (!timestamp) return '--';
  const diff = Date.now() - timestamp;
  const absDiff = Math.abs(diff);
  const isFuture = diff < 0;

  if (absDiff < 60_000) return isFuture ? 'in < 1 min' : t('settings.billing.justNow');
  if (absDiff < 3600_000) {
    const mins = Math.round(absDiff / 60_000);
    return isFuture ? `in ${mins} min` : t('settings.backup.account.minAgo', { mins });
  }
  if (absDiff < 86400_000) {
    const hrs = Math.round(absDiff / 3600_000);
    return isFuture ? `in ${hrs}h` : t('settings.billing.hAgo', { hrs });
  }
  const days = Math.round(absDiff / 86400_000);
  return isFuture ? `in ${days}d` : t('settings.backup.account.dAgo', { days });
}

function formatDuration(secs) {
  if (!secs || secs < 1) return '< 1s';
  if (secs < 60) return `${Math.round(secs)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return s > 0 ? t('settings.backup.account.mS', { m, s }) : t('settings.backup.account.m', { m });
}

function formatSize(bytes) {
  if (bytes == null) return '--';
  if (bytes >= 1073741824) return t('settings.backup.account.gb', { bytes: (bytes / 1073741824).toFixed(2) });
  if (bytes >= 1048576) return t('settings.backup.account.mb', { bytes: (bytes / 1048576).toFixed(2) });
  if (bytes >= 1024) return t('settings.backup.account.kb', { bytes: (bytes / 1024).toFixed(0) });
  return t('settings.backup.account.b', { bytes });
}

function formatTimestamp(ts) {
  if (!ts) return '--';
  return formatDateTime(ts) || '--';
}

const selectClass = 'w-full px-4 py-2 text-sm bg-mail-surface border border-mail-border rounded-lg text-mail-text focus:outline-none focus:ring-1 focus:ring-mail-accent';

const BackupAccountCard = React.forwardRef(function BackupAccountCard({ account, isPaidUser, globalEnabled, highlighted, onUpgrade }, ref) {
  const t = useT();
  const pa = usePrivateAttr();
  const priceBlurb = usePremiumPriceBlurb();
  const backupSchedules = useSettingsStore(s => s.backupSchedules);
  const backupState = useSettingsStore(s => s.backupState);
  const backupHistory = useSettingsStore(s => s.backupHistory);
  const accountColors = useSettingsStore(s => s.accountColors);
  const avatarImage = useAccountImage(account);
  const upsellBackupShown = useSettingsStore(s => s.upsellBackupShown);
  const setBackupSchedule = useSettingsStore(s => s.setBackupSchedule);
  const globalScope = useSettingsStore(s => s.backupScope);
  const activeBackup = useBackupStore(s => s.activeBackup);
  const queue = useBackupStore(s => s.queue);
  const nativeStatus = useBackupStore(s => s.nativeStatus);
  const nativeError = useBackupStore(s => s.nativeError);
  const uncertainNative = nativeError || (nativeStatus?.active?.accountId === account.id && nativeStatus.active.stage === 'uncertain');
  const pendingNative = nativeStatus?.pendingAccess?.some(i => i.accountId === account.id);

  const config = backupSchedules[account.id] || { enabled: false, interval: 'daily', hourlyInterval: 1, timeOfDay: '03:00', dayOfWeek: 1 };
  const state = backupState[account.id] || {};
  const history = (backupHistory[account.id] || []).slice(0, 5);

  const [runningManual, setRunningManual] = useState(false);
  const [manualStatus, setManualStatus] = useState('idle');
  const [manualError, setManualError] = useState(null);
  // What the vault holds for this account: its archived copies, the ones a
  // backup saved, never what the download mode only cached.
  const [vault, setVault] = useState(null);
  const [accountFolders, setAccountFolders] = useState([]);
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [archiveProgress, setArchiveProgress] = useState(null);
  const [backupStatusData, setBackupStatusData] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [backupStatusError, setBackupStatusError] = useState(null);

  // Whoever started this run - the schedule, "Back up all", or this card - the
  // card shows it. `done` is the 3s "Complete" tail, not a live run.
  const isActive = !!activeBackup?.active && !activeBackup.done && activeBackup.accountId === account.id;
  const isQueued = queue.includes(account.id);
  // Progress is already fenced by account, run and execution in the facade.
  const live = !isActive ? null : {
    folder: activeBackup.folder,
    completedFolders: activeBackup.completedFolders,
    totalFolders: activeBackup.totalFolders,
    completedEmails: activeBackup.completedEmails,
    missingInFolder: activeBackup.missingInFolder || 0,
    checkedInFolder: activeBackup.checkedInFolder || 0,
    toCheckInFolder: activeBackup.toCheckInFolder || 0,
  };
  const barPercent = live && live.totalFolders > 0
    ? Math.round((live.completedFolders / live.totalFolders) * 100)
    : null;

  useEffect(() => {
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke) return;
    invoke('list_mailboxes', { accountJson: JSON.stringify(account) })
      .then(folders => setAccountFolders((folders || []).filter(f => !f.noselect).map(f => f.name || f.path)))
      .catch(() => {});
  }, [account.id]);

  // Read again whenever a run ends (or its outcome lands): a run that saved
  // mail and then failed still put it in the vault.
  useEffect(() => {
    if (!window.__TAURI__?.core?.invoke) return;
    let current = true;
    send('maildir_storage_stats', { accountId: account.id })
      .then(stats => { if (current) setVault(stats ? { count: stats.vaultCount ?? null, bytes: stats.vaultBytes ?? null } : null); })
      .catch(() => {});
    return () => { current = false; };
  }, [account.id, state.lastBackupTime, state.lastStatus, isActive]);

  useEffect(() => {
    let unlistenArchive;
    (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        unlistenArchive = await listen('archive-progress', (event) => {
          const p = event.payload;
          // Task 3.3 (R3.2): archive-progress now carries operation + accountId,
          // a strictly more precise gate than the old isBackupActive latch this
          // replaced (that latch only ever tracked this same account's own
          // backup-progress stream, indirectly, for an event with no account
          // of its own). The card's `{live && ...}` render already covers the
          // "is a run for this account showing" half.
          if (p.operation !== 'backup' || p.accountId !== account.id) return;
          // An event without the field means the drive recovered - clear the notice.
          setArchiveProgress(p.active ? { total: p.total, completed: p.completed, slowDriveMs: p.slowDriveMs ?? null } : null);
        });
      } catch {}
    })();
    return () => { unlistenArchive?.(); };
  }, [account.id]);

  const handleToggle = useCallback(() => {
    const newConfig = { ...config, enabled: !config.enabled };
    setBackupSchedule(account.id, newConfig);
  }, [account.id, config, setBackupSchedule]);

  const handleConfigChange = useCallback((key, value) => {
    const newConfig = { ...config, [key]: value };
    setBackupSchedule(account.id, newConfig);
  }, [account.id, config, setBackupSchedule]);

  const handleManualBackup = useCallback(async () => {
    if (runningManual) return;
    setRunningManual(true);
    setManualStatus('idle');
    setManualError(null);
    try {
      const result = await backupScheduler.triggerManualBackup(account.id);
      if (result.status === 'success') {
        setManualStatus('success');
        setTimeout(() => setManualStatus('idle'), 2000);
      } else if (result.status === 'limit_reached') {
        // Not a failure: the account's daily download limit is spent and the
        // backup carries on after midnight UTC. Shown as a notice, not an error.
        setManualStatus('error');
        setManualError(result.message);
      } else if (result.status === 'degraded') {
        setManualStatus('degraded');
        setManualError(result.message || 'Backed up locally, but external backup failed for some emails.');
        setTimeout(() => setManualStatus('idle'), 5000);
      } else {
        setManualStatus('error');
        setManualError(result.message || 'Backup failed');
      }
    } catch (err) {
      console.error('Manual backup failed:', err);
      setManualStatus('error');
      setManualError(err.message || 'Backup failed');
    } finally {
      setRunningManual(false);
    }
  }, [account.id, runningManual]);

  const avatarColor = getAccountColor(accountColors, account);
  const avatarInitial = getAccountInitial(account);

  const verificationSection = (
    <div className="pt-3 border-t border-mail-border">
      {backupStatusData ? (
        <BackupVerificationTree data={backupStatusData} onHide={() => setBackupStatusData(null)} />
      ) : (
        <div className="space-y-2">
          <button
            onClick={async () => {
              setLoadingStatus(true);
              setBackupStatusError(null);
              try {
                const resolved = await resolveServerAccount(account.id, account);
                if (!resolved.ok) throw new Error(resolved.message);
                const result = await api.backupStatus(account.id, JSON.stringify(resolved.account), null);
                setBackupStatusData(result);
                if (!result?.folders?.length && !result?.total_server && !result?.total_app && !result?.total_external) {
                  setBackupStatusError('No backup coverage data is available for this account yet.');
                }
              } catch (e) {
                console.error('Backup status check failed:', e);
                // The daemon answers with a catalog key, with the folder it is about
                // after a colon; Tauri rejects with the bare string.
                const why = String(e?.message || e || '');
                const [, key, folder] = why.match(/^(errors\.[\w.]+)(?:: (.*))?$/) || [];
                setBackupStatusError(key ? tr(key, { folder: decodeImapUtf7(folder || '') }) : why || 'Could not verify backup coverage for this account.');
              } finally {
                setLoadingStatus(false);
              }
            }}
            disabled={loadingStatus}
            className="text-xs text-mail-accent-text hover:underline flex items-center gap-1"
          >
            {loadingStatus ? <Loader size={10} className="animate-spin" /> : <Shield size={10} />}
            {loadingStatus ? tr('settings.daemon.checking') : tr('settings.backup.account.verifyBackupCoverage')}
          </button>
          {backupStatusError && (
            <div className="text-xs text-mail-warning">
              {backupStatusError}
            </div>
          )}
        </div>
      )}
    </div>
  );

  // Why the last run did not finish cleanly. Every layout shows it: the
  // sidebar's "Backup failed, click to view" opens this card.
  const lastRunNotice = (
    <>
      {state.lastStatus === 'failed' && state.lastError && (
        <div className="text-mail-danger text-xs" data-testid="backup-failed-notice">{tErr(state.lastError)}</div>
      )}
      {state.lastStatus === 'limit' && (
        <div className="flex items-start gap-2 text-xs text-mail-warning bg-mail-warning-tint border border-mail-warning/20 rounded-lg p-2" data-testid="backup-limit-notice">
          <AlertCircle size={14} className="flex-shrink-0 mt-0.5" />
          <span>{state.lastError ? tErr(state.lastError) : t('sidebar.backupPausedAtDailyLimit')}</span>
        </div>
      )}
      {state.lastStatus === 'degraded' && (
        <div className="flex items-start gap-2 text-xs text-mail-warning bg-mail-warning-tint border border-mail-warning/20 rounded-lg p-2">
          <AlertCircle size={14} className="flex-shrink-0 mt-0.5" />
          <span>{state.lastError ? tErr(state.lastError) : t('settings.backup.account.backedUpLocallyExternalFailed')}</span>
        </div>
      )}
    </>
  );

  const scheduleContent = (
    <div className="space-y-4">
      <AnimatePresence>
        {(config.enabled || globalEnabled) && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden"
          >
            <div className="space-y-3 pt-3 border-t border-mail-border">
              <div className="pt-3 border-t border-mail-border">
                <label className="text-xs text-mail-text-muted mb-1 block">{t('settings.backup.account.whatBackUp')}</label>
                <select aria-label={t('settings.backup.account.whatBackUp')}
                  value={config.scope || ''}
                  onChange={(e) => handleConfigChange('scope', e.target.value || null)}
                  className={selectClass}
                >
                  <option value="">{tr('settings.backup.account.useGlobalSetting', { scope: globalScope === 'all' ? tr('settings.storage.allEmails') : tr('settings.backup.account.archivedOnly') })}</option>
                  <option value="archived">{t('settings.backup.account.archivedEmailsOnly')}</option>
                  <option value="all">{t('settings.backup.account.allEmailsDownloadFromServer')}</option>
                </select>
              </div>

              <div className="pt-3 border-t border-mail-border">
                <div className="flex items-center justify-between mb-2">
                  <label className="text-xs text-mail-text-muted">{t('settings.backup.account.foldersBackUp')}</label>
                  <Button variant="link" size="xs" className="p-0 text-xs"
                    onClick={() => setShowFolderPicker(!showFolderPicker)}
                  >
                    {showFolderPicker ? tr('settings.backup.verify.hide') : (config.folders ? tr('settings.backup.account.selected', { config: config.folders.length }) : tr('search.allFolders'))}
                  </Button>
                </div>
                {showFolderPicker && accountFolders.length > 0 && (
                  <div className="space-y-1 max-h-32 overflow-y-auto bg-mail-bg rounded-lg p-2 border border-mail-border">
                    <label className="flex items-center gap-2 text-xs text-mail-text py-0.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={!config.folders}
                        onChange={() => handleConfigChange('folders', config.folders ? null : accountFolders.slice())}
                        className="accent-mail-accent"
                      />
                      <span className="font-medium">{t('settings.backup.account.allFolders')}</span>
                    </label>
                    {accountFolders.map(folder => (
                      <label key={folder} className="flex items-center gap-2 text-xs text-mail-text py-0.5 cursor-pointer pl-4">
                        <input
                          type="checkbox"
                          checked={!config.folders || config.folders.includes(folder)}
                          disabled={!config.folders}
                          onChange={() => {
                            const current = config.folders || accountFolders.slice();
                            const updated = current.includes(folder)
                              ? current.filter(f => f !== folder)
                              : [...current, folder];
                            handleConfigChange('folders', updated.length === accountFolders.length ? null : updated);
                          }}
                          className="accent-mail-accent"
                        />
                        {decodeImapUtf7(folder)}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Status Row */}
      <div className="grid grid-cols-3 gap-4 pt-3 border-t border-mail-border">
        <div>
          <div className="text-xs text-mail-text-muted">{t('settings.backup.account.lastBackup')}</div>
          <div className="text-sm font-semibold text-mail-text">{formatRelativeTime(state.lastBackupTime)}</div>
        </div>
        <div>
          <div className="text-xs text-mail-text-muted">{t('settings.backup.account.backedUp')}</div>
          <div className="text-sm font-semibold text-mail-text">{vault?.count == null ? '--' : tr('common.emailCount', { count: vault.count })}</div>
        </div>
        <div>
          <div className="text-xs text-mail-text-muted">{t('settings.backup.account.storage')}</div>
          <div className="text-sm font-semibold text-mail-text">{formatSize(vault?.bytes)}</div>
        </div>
      </div>

      {verificationSection}

      {uncertainNative && <div role="status" className="text-xs text-mail-text-muted">{t('svc.backupScheduler.uncertain')}</div>}
      {pendingNative && <div role="status" className="text-xs text-mail-text-muted">{t('svc.backupScheduler.pendingAccess')}</div>}
      {lastRunNotice}

      {/* History Table */}
      <div className="pt-3 border-t border-mail-border">
        <div className="text-xs text-mail-text-muted mb-2">{t('settings.backup.account.recentBackups')}</div>
        {history.length > 0 ? (
          <div className="space-y-1.5">
            {history.map((entry, i) => (
              <div key={i} className="flex items-center justify-between text-xs p-2 bg-mail-bg rounded-lg">
                <span className="text-mail-text-muted w-36">{formatTimestamp(entry.timestamp)}</span>
                <span className="text-mail-text w-24">{tr('common.emailCount', { count: entry.emailsBackedUp })}</span>
                <span className="text-mail-text-muted w-20">{formatDuration(entry.durationSecs)}</span>
                {entry.success && entry.externalCopyOk !== false ? (
                  <span className="text-mail-success flex items-center gap-1">
                    <CheckCircle2 size={12} /> {t('settings.backup.account.success')}
                  </span>
                ) : entry.success && entry.externalCopyOk === false ? (
                  <span className="text-mail-warning flex items-center gap-1" title={entry.externalCopyError ? tErr(entry.externalCopyError) : 'External copy failed'}>
                    <AlertCircle size={12} /> {t('settings.backup.account.partial')}
                  </span>
                ) : (
                  <span className="text-mail-danger flex items-center gap-1" title={entry.error || ''}>
                    <XCircle size={12} /> {entry.error ? entry.error.slice(0, 30) : tr('settings.migration.failed')}
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="text-mail-text-muted text-xs">{t('settings.backup.account.noBackupHistoryYet')}</div>
        )}
      </div>

      {/* Back up now button + live progress */}
      <div data-testid="backup-now-controls" className="pt-3 border-t border-mail-border space-y-2">
        {live && (
          <div className="space-y-2" data-testid="backup-card-progress">
            <div className="flex items-center justify-between text-xs">
              <span className="text-mail-text font-medium">
                {decodeImapUtf7(live.folder) || tr('settings.migration.starting')}
                {live.totalFolders > 0 && ` (${live.completedFolders}/${live.totalFolders} folders)`}
              </span>
              <span className="text-mail-text-muted">
                {live.toCheckInFolder > 0
                  ? t('settings.backup.account.verifying', { checked: formatCount(live.checkedInFolder), total: formatCount(live.toCheckInFolder) })
                  : t('settings.backup.account.emailsBackedUp', { count: live.completedEmails || 0 })}
                {live.missingInFolder > 0 && t('settings.backup.account.toDownloadSuffix', { count: live.missingInFolder })}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-mail-border overflow-hidden">
              {barPercent === null ? (
                // Nothing to measure yet (Starting...) - show motion, not an empty track.
                <div className="h-1.5 w-1/3 rounded-full bg-mail-accent animate-pulse" data-testid="backup-card-bar" />
              ) : (
                <div
                  className="h-1.5 rounded-full bg-mail-accent transition-all"
                  style={{ width: `${barPercent}%` }}
                  data-testid="backup-card-bar"
                />
              )}
            </div>
            {archiveProgress && archiveProgress.total > 0 && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs text-mail-text-muted">
                  <span>{t('settings.backup.account.downloadingEmails', { completed: archiveProgress.completed, total: archiveProgress.total })}</span>
                  <span>{Math.round((archiveProgress.completed / archiveProgress.total) * 100)}%</span>
                </div>
                <div className="h-1 rounded-full bg-mail-border overflow-hidden">
                  <div className="h-1 rounded-full bg-mail-success transition-all" style={{ width: `${Math.round((archiveProgress.completed / archiveProgress.total) * 100)}%` }} />
                </div>
                {archiveProgress.slowDriveMs ? (
                  <p className="text-xs text-mail-warning mt-1">
                    {t('settings.backup.account.slowDrive', { secs: (archiveProgress.slowDriveMs / 1000).toFixed(1), pause: 30 })}
                  </p>
                ) : null}
              </div>
            )}
          </div>
        )}
        <button
          data-testid="backup-now-button"
          onClick={handleManualBackup}
          disabled={runningManual || isActive || isQueued}
          className="bg-mail-accent/10 text-mail-accent-text rounded-lg px-4 py-2 text-sm font-semibold hover:bg-mail-accent/20 transition-colors disabled:opacity-50 flex items-center gap-2"
        >
          {isQueued ? (
            <>
              <Loader size={14} className="animate-spin" />
              {tr('svc.backupScheduler.queued')}
            </>
          ) : isActive ? (
            <>
              <Loader size={14} className="animate-spin" />
              {live.folder ? tr('settings.backup.account.backingUp', { backupProgress: live.folder }) : tr('settings.backup.account.backingUp2')}
            </>
          ) : manualStatus === 'success' ? (
            <span className="text-mail-success">{t('settings.backup.account.done')}</span>
          ) : manualStatus === 'degraded' ? (
            <span className="text-mail-warning">{t('settings.backup.account.partial')}</span>
          ) : (
            'Back up now'
          )}
        </button>
        {manualStatus === 'degraded' && manualError && (
          <div className="text-xs text-mail-warning">{manualError}</div>
        )}
        {manualStatus === 'error' && manualError && (
          <div className="text-xs text-mail-warning">{manualError}</div>
        )}
      </div>
    </div>
  );

  return (
    <div
      ref={ref}
      data-testid="backup-account-card"
      data-account-id={account.id}
      className={`bg-mail-surface border rounded-xl p-5 transition-all duration-500 ${
        highlighted ? 'border-mail-accent ring-2 ring-mail-accent/30' : 'border-mail-border'
      }`}
    >
      {/* Account Header */}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-3">
          <AccountAvatar
            className="w-8 h-8 rounded-full flex items-center justify-center text-white text-sm font-bold"
            color={avatarColor} initial={avatarInitial} image={avatarImage}
          />
          <div className="flex-1 min-w-0">
            <span className="text-sm font-medium text-mail-text"><Private kind="email">{account.email}</Private></span>
            {globalEnabled && (
              <span className="text-xs text-mail-accent-text ml-2">{t('settings.backup.account.usingGlobalSchedule')}</span>
            )}
          </div>
        </div>
        {isPaidUser && !globalEnabled ? (
          <div aria-label={`Enable backup schedule for ${pa(account.email, 'email')}`}>
            <ToggleSwitch label={`${t('settings.backup.schedule.automaticBackup')}: ${pa(account.email, 'email')}`} active={config.enabled} onClick={handleToggle} />
          </div>
        ) : !isPaidUser && !IS_APPSTORE_BUILD && upsellBackupShown && onUpgrade ? (
          <button
            onClick={onUpgrade}
            className="text-xs px-2.5 py-1 rounded-full border border-mail-border text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover transition-colors whitespace-nowrap"
          >
            {t('settings.backup.account.automate')}
          </button>
        ) : null}
      </div>

      {/* Outside the Premium gate: what is not in the vault yet, for everyone. */}
      <VaultGapRow account={account} />

      {/* Premium gate or schedule content */}
      {!isPaidUser ? (
        <div className="relative">
          <div className="opacity-30 blur-[1px] pointer-events-none select-none" aria-hidden="true">
            {scheduleContent}
          </div>
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-mail-surface/60 backdrop-blur-[1px] rounded-lg">
            <div className="flex flex-col items-center gap-3 text-center px-6">
              <div className="w-12 h-12 rounded-full bg-mail-accent-tint border border-mail-accent/30 flex items-center justify-center">
                <Clock size={20} className="text-mail-accent-text" />
              </div>
              <div>
                <p className="text-sm font-semibold text-mail-text mb-1">{t('common.premiumFeature')}</p>
                <p className="text-xs text-mail-text-muted max-w-[280px]">
                  {t('settings.backup.account.scheduleAutomaticBackupsKeepEmails')}
                </p>
                {/* MAS builds must not advertise the web subscription — no external
                    purchase price, no path to Stripe checkout. */}
                {!IS_APPSTORE_BUILD && (
                  <p className="text-xs text-mail-text-muted mt-1">{priceBlurb}</p>
                )}
              </div>
              {!IS_APPSTORE_BUILD && onUpgrade && (
                <Button variant="primary" size="sm" pill className="text-xs font-semibold" onClick={onUpgrade}>
                  {t('common.upgrade')}
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : globalEnabled ? (
        <div className="space-y-4">
          <div className="grid grid-cols-4 gap-4 pt-3 border-t border-mail-border">
            <div>
              <div className="text-xs text-mail-text-muted">{t('settings.backup.account.lastBackup')}</div>
              <div className="text-sm font-semibold text-mail-text">{formatRelativeTime(state.lastBackupTime)}</div>
            </div>
            <div>
              <div className="text-xs text-mail-text-muted">{t('settings.backup.account.nextRun')}</div>
              <div className="text-sm font-semibold text-mail-text">{formatRelativeTime(nativeStatus?.nextEligibleTimes?.[account.id])}</div>
            </div>
            <div>
              <div className="text-xs text-mail-text-muted">{t('settings.backup.account.backedUp')}</div>
              <div className="text-sm font-semibold text-mail-text">{vault?.count == null ? '--' : tr('common.emailCount', { count: vault.count })}</div>
            </div>
            <div>
              <div className="text-xs text-mail-text-muted">{t('settings.backup.account.storage')}</div>
              <div className="text-sm font-semibold text-mail-text">{formatSize(vault?.bytes)}</div>
            </div>
          </div>
          {verificationSection}
          {lastRunNotice}
          <div data-testid="backup-now-controls" className="pt-2 border-t border-mail-border space-y-2">
            {live && (
              <div className="space-y-1" data-testid="backup-card-progress">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-mail-text">
                    {decodeImapUtf7(live.folder) || tr('settings.migration.starting')}
                    {live.totalFolders > 0 && ` (${live.completedFolders}/${live.totalFolders})`}
                  </span>
                  <span className="text-mail-text-muted">{tr('common.emailCount', { count: live.completedEmails || 0 })}</span>
                </div>
                <div className="h-1 rounded-full bg-mail-border overflow-hidden">
                  {barPercent === null ? (
                    <div className="h-1 w-1/3 rounded-full bg-mail-accent animate-pulse" data-testid="backup-card-bar" />
                  ) : (
                    <div className="h-1 rounded-full bg-mail-accent transition-all" style={{ width: `${barPercent}%` }} data-testid="backup-card-bar" />
                  )}
                </div>
              </div>
            )}
            <Button variant="accentTint" size="sm" className="text-xs"
              data-testid="backup-now-button"
              onClick={handleManualBackup}
              disabled={runningManual || isActive || isQueued}
            >
              {isQueued || isActive ? <Loader size={12} className="animate-spin" /> : manualStatus === 'success' ? <CheckCircle2 size={12} /> : <HardDrive size={12} />}
              {isQueued ? tr('svc.backupScheduler.queued')
                : isActive ? tr('settings.backup.account.backingUp', { backupProgress: live.folder || '' })
                : manualStatus === 'success' ? tr('settings.backup.account.done')
                : tr('settings.backup.account.backUpNow')}
            </Button>
            {manualStatus === 'error' && manualError && (
              <div className="text-xs text-mail-warning">{manualError}</div>
            )}
          </div>
        </div>
      ) : (
        scheduleContent
      )}
    </div>
  );
});

export default BackupAccountCard;
