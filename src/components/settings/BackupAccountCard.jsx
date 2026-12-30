import { Button } from '../ui/Button';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSettingsStore, getAccountInitial, getAccountColor, hasPremiumAccess } from '../../stores/settingsStore';
import { useBackupStore } from '../../stores/backupStore';
import { formatCount } from '../../utils/formatCount';
import { useBackupEmail } from '../../hooks/useBackupEmail';
import { BackupArchived, BackupLanes, BackupMissing, BackupRun, backupVerdict, lacking } from './BackupCoverage';
import { backupScheduler } from '../../services/backupScheduler';
import * as api from '../../services/api';
import { resolveServerAccount } from '../../services/authUtils';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { formatDateTime } from '../../utils/dateFormat';
import { usePremiumPriceBlurb } from '../../hooks/usePremiumPricing.js';
import BackupVerificationTree from './BackupVerificationTree';
import VaultGapRow from './VaultGapRow';
import BackupMode from './BackupMode';
import RecordsArchive from './records/RecordsArchive';
import { send } from '../../services/transport';
import { saveBackupReport } from '../../services/backupReport';
import { useDrivePremiumLocked } from '../../hooks/useBackupsEntitled';
import {
  Clock,
  FileText,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Loader,
  Shield,
} from 'lucide-react';
import { decodeImapUtf7 } from '../../utils/imapUtf7';
import { t as tr, t, tErr, useT   } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { useBackupPause } from '../../hooks/useBackupPause';
import { useAccountImage } from '../../hooks/useAccountImages';
import { AccountAvatar } from '../ui/AccountAvatar';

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

// One account at a time: a screen of cards must not open a connection each.
let comparing = Promise.resolve();

const BackupAccountCard = React.forwardRef(function BackupAccountCard({ account, isPaidUser, globalEnabled, highlighted, onUpgrade, onChooseFolder }, ref) {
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
  const externalBackupLocation = useSettingsStore(s => s.externalBackupLocation);
  const activeBackup = useBackupStore(s => s.activeBackup);
  const queue = useBackupStore(s => s.queue);
  const nativeStatus = useBackupStore(s => s.nativeStatus);
  const nativeError = useBackupStore(s => s.nativeError);
  const uncertainNative = nativeError || (nativeStatus?.active?.accountId === account.id && nativeStatus.active.stage === 'uncertain');
  const pendingNative = nativeStatus?.pendingAccess?.some(i => i.accountId === account.id);

  const config = backupSchedules[account.id] || { enabled: false, interval: 'daily', hourlyInterval: 1, timeOfDay: '03:00', dayOfWeek: 1 };
  const state = backupState[account.id] || {};
  const paused = useBackupPause(account.id);
  const archiveMode = useSettingsStore(s => !!s.backupModes?.[account.id]?.archive);
  const history = (backupHistory[account.id] || []).slice(0, 5);

  const [runningManual, setRunningManual] = useState(false);
  const [manualStatus, setManualStatus] = useState('idle');
  const [manualError, setManualError] = useState(null);
  // What the vault holds for this account: its archived copies, the ones a
  // backup saved, never what the download mode only cached.
  const [vault, setVault] = useState(null);
  const [slowDriveMs, setSlowDriveMs] = useState(null);
  const [backupStatusData, setBackupStatusData] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [backupStatusError, setBackupStatusError] = useState(null);
  const [reportNote, setReportNote] = useState(null);
  const driveLocked = useDrivePremiumLocked();

  // Whoever started this run - the schedule, "Back up all", or this card - the
  // card shows it. `done` is the 3s "Complete" tail, not a live run.
  const isActive = !!activeBackup?.active && !activeBackup.done && activeBackup.accountId === account.id;
  const queueIndex = queue.indexOf(account.id);
  const isQueued = queueIndex >= 0;
  // Progress is already fenced by account, run and execution in the facade.
  const live = isActive ? activeBackup : null;
  const coverage = live?.coverage || nativeStatus?.coverage?.[account.id] || null;
  const folderPath = externalBackupLocation?.displayPath || null;
  const activeEmail = useBackupEmail(activeBackup);
  const verdict = backupVerdict({
    live, pending: pendingNative, queued: isQueued, paused, coverage,
    lastStatus: state.lastStatus, lastBackupTime: state.lastBackupTime, hasFolder: !!folderPath,
  });
  // Nothing writes to the folder now, and the last run did reach it.
  const archived = !live && !pendingNative && !isQueued && !!folderPath && !driveLocked
    && !['failed', 'degraded'].includes(state.lastStatus);
  const nextRun = nativeStatus?.nextEligibleTimes?.[account.id];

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
          setSlowDriveMs(p.active ? p.slowDriveMs ?? null : null);
        });
      } catch {}
    })();
    return () => { unlistenArchive?.(); };
  }, [account.id]);

  // Counts the server, the vault and the backup folder. The daemon keeps the
  // result, so the bars above read it too.
  const compare = async () => {
    setLoadingStatus(true);
    const mine = comparing.then(async () => {
      const resolved = await resolveServerAccount(account.id, account);
      if (!resolved.ok) throw new Error(resolved.message);
      return api.backupStatus(account.id, JSON.stringify(resolved.account), null);
    });
    comparing = mine.catch(() => {});
    try {
      const result = await mine;
      await backupScheduler.refresh();
      return result;
    } finally {
      setLoadingStatus(false);
    }
  };

  // Nothing counted since the last backup, or the backup folder is new: count
  // now, once, rather than leave the card without bars until the next run.
  const uncounted = isPaidUser && !!nativeStatus && !live && !pendingNative && !isQueued && !paused
    && (coverage ? (coverage.copied == null && !!folderPath) || !coverage.unique : state.lastBackupTime > 0);
  const counted = useRef(false);
  useEffect(() => {
    // A run of an account whose server keeps no list leaves this to a check.
    if (live) counted.current = false;
    if (!uncounted || counted.current) return;
    counted.current = true;
    compare().catch(e => console.warn('Backup counts unavailable:', e));
  }, [uncounted, !!live]);

  const handleToggle = useCallback(() => {
    const newConfig = { ...config, enabled: !config.enabled };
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
        // Not a failure: the pause notice says why and when it goes on.
        setManualStatus('idle');
      } else if (result.status === 'degraded') {
        setManualStatus('degraded');
        setManualError(result.message || t('settings.backup.account.externalFailedSome'));
        setTimeout(() => setManualStatus('idle'), 5000);
      } else {
        setManualStatus('error');
        setManualError(result.message || t('settings.backup.account.backupFailed'));
      }
    } catch (err) {
      console.error('Manual backup failed:', err);
      setManualStatus('error');
      setManualError(err.message || t('settings.backup.account.backupFailed'));
    } finally {
      setRunningManual(false);
    }
  }, [account.id, runningManual]);

  const avatarColor = getAccountColor(accountColors, account);
  const avatarInitial = getAccountInitial(account);

  const check = async () => {
    setBackupStatusError(null);
    try {
      const result = await compare();
      setBackupStatusData(result);
      if (!result?.folders?.length && !result?.total_server && !result?.total_app && !result?.total_external) {
        setBackupStatusError(tr('settings.backup.account.noCoverageDataYet'));
      }
      return result;
    } catch (e) {
      console.error('Backup status check failed:', e);
      // The daemon answers with a catalog key, with the folder it is about
      // after a colon; Tauri rejects with the bare string.
      const why = String(e?.message || e || '');
      const [, key, folder] = why.match(/^(errors\.[\w.]+)(?:: (.*))?$/) || [];
      setBackupStatusError(key ? tr(key, { folder: decodeImapUtf7(folder || '') }) : why || tr('settings.backup.account.couldNotVerifyCoverage'));
      return null;
    }
  };

  // Always from a fresh comparison: a report says how things are now.
  const saveReport = async () => {
    setReportNote(null);
    const data = await check();
    if (!data) return;
    try {
      const saved = await saveBackupReport({ account, data, folderPath, driveLocked, lastBackupTime: state.lastBackupTime });
      if (saved) setReportNote('settings.backup.report.saved');
    } catch (e) {
      console.error('Backup report not saved:', e);
      setReportNote('settings.backup.report.failed');
    }
  };
  const reportButton = (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" data-testid="backup-report" onClick={saveReport} disabled={loadingStatus}
        className="text-xs text-mail-accent-text hover:underline flex items-center gap-1">
        <FileText size={10} /> {tr('settings.backup.report.save')}
      </button>
      {reportNote && <span role="status" className="text-xs text-mail-text-muted">{tr(reportNote)}</span>}
    </div>
  );

  const verificationSection = (
    <div className="pt-3 border-t border-mail-border">
      {backupStatusData ? (
        <div className="space-y-2">
          <BackupVerificationTree data={backupStatusData} onHide={() => setBackupStatusData(null)} />
          {reportButton}
        </div>
      ) : (
        <div className="space-y-2">
          <button
            onClick={check}
            disabled={loadingStatus}
            className="text-xs text-mail-accent-text hover:underline flex items-center gap-1"
          >
            {loadingStatus ? <Loader size={10} className="animate-spin" /> : <Shield size={10} />}
            {loadingStatus ? tr('settings.daemon.checking') : tr('settings.backup.account.verifyBackupCoverage')}
          </button>
          {reportButton}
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
      {state.lastStatus === 'failed' && !live && state.lastError && (
        <div className="text-mail-danger text-xs" data-testid="backup-failed-notice">{tErr(state.lastError)}</div>
      )}
      {paused && (
        <div className="flex items-start gap-2 text-xs text-mail-warning bg-mail-warning-tint border border-mail-warning/20 rounded-lg p-2" data-testid="backup-limit-notice">
          <AlertCircle size={14} className="flex-shrink-0 mt-0.5" />
          <span>{paused}</span>
        </div>
      )}
      {state.lastStatus === 'degraded' && !live && !lacking(coverage) && (
        <div className="flex items-start gap-2 text-xs text-mail-warning bg-mail-warning-tint border border-mail-warning/20 rounded-lg p-2">
          <AlertCircle size={14} className="flex-shrink-0 mt-0.5" />
          <span>{state.lastError ? tErr(state.lastError) : t('settings.backup.account.backedUpLocallyExternalFailed')}</span>
        </div>
      )}
    </>
  );

  const verdictLine = {
    accent: 'text-mail-accent-text', success: 'text-mail-success', warning: 'text-mail-warning',
    danger: 'text-mail-danger', muted: 'text-mail-text-muted',
  }[verdict.tone];
  const verdictText = verdict.key === 'pending' ? t('svc.backupScheduler.pendingAccess')
    : verdict.key === 'waiting' ? t('settings.backup.status.waiting', { position: queueIndex + 1, total: queue.length })
    : t(`settings.backup.status.${verdict.key}`, { count: verdict.count, n: verdict.count && formatCount(verdict.count) });

  // One reading of the account for every layout: where its emails are, what is
  // missing, what runs now, and when it ran last.
  const statusContent = (
    <div className="space-y-4 pt-3 border-t border-mail-border">
      {archived && <BackupArchived coverage={coverage} />}
      <BackupLanes safe={['safe', 'labels'].includes(verdict.key)} coverage={coverage} vaultCount={vault?.count} live={!!live} checking={loadingStatus} folderPath={folderPath} onChooseFolder={onChooseFolder} />
      <BackupMissing accountId={account.id} coverage={coverage} live={!!live} />
      {uncertainNative && <div role="status" className="text-xs text-mail-text-muted">{t('svc.backupScheduler.uncertain')}</div>}
      {lastRunNotice}

      <div data-testid="backup-now-controls" className="space-y-3">
        {live ? (
          <BackupRun run={live} testId="backup-card-progress" barTestId="backup-card-bar">
            {slowDriveMs ? (
              <p className="text-xs text-mail-warning">
                {t('settings.backup.account.slowDrive', { secs: (slowDriveMs / 1000).toFixed(1), pause: 30 })}
              </p>
            ) : null}
          </BackupRun>
        ) : (
          <Button variant="accentTint" size="sm" className="text-xs"
            data-testid="backup-now-button"
            onClick={handleManualBackup}
            disabled={runningManual || isQueued}
            loading={runningManual || isQueued}
          >
            {isQueued ? tr('svc.backupScheduler.queued')
              : manualStatus === 'success' ? t('settings.backup.account.done')
              : tr(lacking(coverage) ? 'settings.backup.status.copyNow' : 'settings.backup.account.backUpNow')}
          </Button>
        )}
        {(manualStatus === 'degraded' || manualStatus === 'error') && manualError && !live && !lacking(coverage) && (
          <div className="text-xs text-mail-warning">{manualError}</div>
        )}
      </div>

      <div className="flex flex-wrap gap-x-6 gap-y-1 pt-3 border-t border-mail-border text-xs text-mail-text-muted">
        {state.lastBackupTime > 0 && <span>{t('settings.backup.status.last', { time: formatTimestamp(state.lastBackupTime) })}</span>}
        {!live && !paused && nextRun > 0 && (
          <span>{nextRun > Date.now() ? t('settings.backup.status.next', { time: formatTimestamp(nextRun) }) : t('settings.backup.status.nextDue')}</span>
        )}
        <span>{t('settings.backup.status.size', { size: formatSize(vault?.bytes) })}</span>
      </div>
      {isPaidUser && <BackupMode account={account} hasFolder={!!folderPath} onChooseFolder={onChooseFolder} />}
      {folderPath && <RecordsArchive account={account} canStart={!!isPaidUser && archiveMode} refresh={state.lastBackupTime} />}
      {verificationSection}
    </div>
  );

  const scheduleContent = (
    <div className="space-y-4">
      {statusContent}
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
                  <span className="text-mail-warning flex items-center gap-1" title={entry.externalCopyError ? tErr(entry.externalCopyError) : t('settings.backup.account.externalCopyFailed')}>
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
              <span className="text-xs text-mail-text-muted ml-2">{t('settings.backup.account.usingGlobalSchedule')}</span>
            )}
            {isPaidUser && (
              <div role="status" data-testid="backup-verdict" data-verdict={verdict.key} className={`text-xs font-semibold ${verdictLine}`}>
                {verdictText}
                {verdict.key === 'waiting' && queueIndex === 0 && activeEmail && activeBackup?.active && (
                  <span className="font-normal text-mail-text-muted"> · {t('settings.backup.status.waitingAfter', { email: pa(activeEmail, 'email') })}</span>
                )}
              </div>
            )}
          </div>
        </div>
        {isPaidUser && !globalEnabled ? (
          <div aria-label={`${t('settings.backup.schedule.automaticBackup')}: ${pa(account.email, 'email')}`}>
            <ToggleSwitch label={`${t('settings.backup.schedule.automaticBackup')}: ${pa(account.email, 'email')}`} active={config.enabled} onClick={handleToggle} />
          </div>
        ) : !isPaidUser && upsellBackupShown && onUpgrade ? (
          <button
            onClick={onUpgrade}
            className="text-xs px-2.5 py-1 rounded-full border border-mail-border text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover transition-colors whitespace-nowrap"
          >
            {t('settings.backup.account.automate')}
          </button>
        ) : null}
      </div>

      {/* Outside the Premium gate. With Premium the status below says the same. */}
      {!isPaidUser && <VaultGapRow account={account} />}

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
                {priceBlurb && (
                  <p className="text-xs text-mail-text-muted mt-1">{priceBlurb}</p>
                )}
              </div>
              {onUpgrade && (
                <Button variant="primary" size="sm" pill className="text-xs font-semibold" onClick={onUpgrade}>
                  {t('common.upgrade')}
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : globalEnabled ? (
        statusContent
      ) : (
        scheduleContent
      )}
    </div>
  );
});

export default BackupAccountCard;
