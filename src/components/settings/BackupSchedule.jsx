import React, { useState, useEffect, useRef } from 'react';
import { useSettingsStore, hasPremiumAccess } from '../../stores/settingsStore';
import { useBackupStore } from '../../stores/backupStore';
import { useAccountStore } from '../../stores/accountStore';
import { backupScheduler } from '../../services/backupScheduler';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import BackupAccountCard from './BackupAccountCard';
import { BackupRun } from './BackupCoverage';
import { Button } from '../ui/Button';
import {
  Clock,
  Loader,
  HardDrive,
} from 'lucide-react';
import { t as tr, useT  } from '../../i18n/index.js';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { useBackupEmail } from '../../hooks/useBackupEmail';

const selectClass = 'w-full px-4 py-2 text-sm bg-mail-surface border border-mail-border rounded-lg text-mail-text focus:outline-none focus:ring-1 focus:ring-mail-accent';

export default function BackupSchedule({ initialAccountId, onUpgrade, onChooseFolder }) {
  const t = useT();
  const pa = usePrivateAttr();
  const cardRefs = useRef({});
  const [highlightedId, setHighlightedId] = useState(null);

  const accounts = useAccountStore(s => s.accounts);
  const hiddenAccounts = useSettingsStore(s => s.hiddenAccounts);
  const getOrderedAccounts = useSettingsStore(s => s.getOrderedAccounts);
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const isPaidUser = hasPremiumAccess(billingProfile);

  const backupGlobalEnabled = useSettingsStore(s => s.backupGlobalEnabled);
  const backupGlobalConfig = useSettingsStore(s => s.backupGlobalConfig);
  const setBackupGlobalEnabled = useSettingsStore(s => s.setBackupGlobalEnabled);
  const setBackupGlobalConfig = useSettingsStore(s => s.setBackupGlobalConfig);
  const savedMailboxConcurrency = useSettingsStore(s => s.backupMailboxConcurrency);
  const setBackupMailboxConcurrency = useSettingsStore(s => s.setBackupMailboxConcurrency);
  const mailboxConcurrency = isPaidUser ? savedMailboxConcurrency : 1;

  const activeBackup = useBackupStore(s => s.activeBackup);
  const backupEmail = useBackupEmail(activeBackup);
  const queue = useBackupStore(s => s.queue);

  const visibleAccounts = getOrderedAccounts(accounts || []).filter(a => !hiddenAccounts?.[a.id]);

  // Scroll to and highlight the target account card
  useEffect(() => {
    if (!initialAccountId) return;
    const timer = setTimeout(() => {
      const el = cardRefs.current[initialAccountId];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setHighlightedId(initialAccountId);
        setTimeout(() => setHighlightedId(null), 2000);
      }
    }, 100);
    return () => clearTimeout(timer);
  }, [initialAccountId]);

  return (
    <div className="space-y-6">
      {/* Automatic Backup */}
      <div className="settings-section">
        <div className="flex items-center justify-between mb-3">
          <div>
            <h4 className="font-semibold text-mail-text flex items-center gap-2">
              <Clock size={18} className="text-mail-accent-text" />
              {t('settings.backup.schedule.automaticBackup')}
            </h4>
            <p className="text-xs text-mail-text-muted mt-0.5">
              {t('settings.backup.schedule.backupsRunAutomaticallyWhenApp')}
            </p>
          </div>
          {/* Free: the switch reads off because nothing runs — the per-account
              cards below carry the upsell. */}
          <ToggleSwitch
            label={t('settings.backup.schedule.automaticBackup')} active={isPaidUser && backupGlobalEnabled}
            onClick={isPaidUser ? () => setBackupGlobalEnabled(!backupGlobalEnabled) : undefined}
            disabled={!isPaidUser}
          />
        </div>

        {isPaidUser && backupGlobalEnabled && (
          <div className="space-y-3 pt-3 border-t border-mail-border">
            <div className="bg-mail-bg rounded-lg p-3">
              <p className="text-xs text-mail-text-muted">
                {t('settings.backup.schedule.whenStopUsingAppFew')}
              </p>
            </div>
            <div>
              <label className="text-xs text-mail-text-muted mb-1 block">{t('settings.backup.schedule.backupFrequency')}</label>
              <select aria-label={t('settings.backup.schedule.backupFrequency')}
                value={backupGlobalConfig.interval}
                onChange={(e) => setBackupGlobalConfig(
                  // Switching into "at set hours" with nothing picked would never
                  // run; seed it with the 03:00 the daily default already uses.
                  e.target.value === 'hours' && !(backupGlobalConfig.hours?.length)
                    ? { interval: 'hours', hours: [3] }
                    : { interval: e.target.value }
                )}
                className={selectClass}
              >
                <option value="hourly">{t('settings.backup.schedule.everyHourIdle')}</option>
                <option value="daily">{t('settings.backup.schedule.onceADayIdle')}</option>
                <option value="weekly">{t('settings.backup.schedule.onceAWeekIdle')}</option>
                <option value="hours">{t('settings.backup.schedule.atSetHoursIdle')}</option>
              </select>
            </div>
            {backupGlobalConfig.interval === 'hours' && (
              <div data-testid="backup-hours-section">
                <label className="text-xs text-mail-text-muted mb-1 block">{t('settings.backup.schedule.pickHours')}</label>
                <div className="flex flex-wrap gap-1" data-testid="backup-hours-picker">
                  {Array.from({ length: 24 }, (_, h) => {
                    const picked = (backupGlobalConfig.hours || []).includes(h);
                    return (
                      <button
                        key={h}
                        type="button"
                        data-hour={h}
                        aria-pressed={picked}
                        onClick={() => {
                          const cur = backupGlobalConfig.hours || [];
                          const next = picked ? cur.filter(x => x !== h) : [...cur, h].sort((a, b) => a - b);
                          setBackupGlobalConfig({ hours: next });
                        }}
                        className={`rounded-md px-2 py-1 text-xs tabular-nums transition-colors ${picked
                          ? 'bg-mail-accent-fill text-white hover:bg-mail-accent/90'
                          : 'bg-mail-bg border border-mail-border text-mail-text-muted hover:text-mail-text hover:border-mail-accent'}`}
                      >
                        {String(h).padStart(2, '0')}
                      </button>
                    );
                  })}
                </div>
                <p className="text-xs text-mail-text-muted mt-1.5">{t('settings.backup.schedule.pickHoursHint')}</p>
              </div>
            )}
          </div>
        )}

        {/* Back up all now button + live progress */}
        <div className={`${isPaidUser && backupGlobalEnabled ? 'pt-3 border-t border-mail-border mt-3' : 'pt-3'} space-y-2`}>
          <div className="flex items-center justify-between gap-4 rounded-lg bg-mail-bg p-3">
            <div>
              <div className="text-sm text-mail-text">{t('settings.backup.schedule.mailboxConcurrency')}</div>
              <div className="text-xs text-mail-text-muted">
                {t(isPaidUser ? 'settings.backup.schedule.mailboxConcurrencyPremium' : 'settings.backup.schedule.mailboxConcurrencyFree')}
              </div>
            </div>
            <select
              data-testid="backup-mailbox-concurrency"
              aria-label={t('settings.backup.schedule.mailboxConcurrency')}
              value={mailboxConcurrency}
              disabled={!isPaidUser}
              onChange={e => setBackupMailboxConcurrency(Number(e.target.value))}
              className="rounded-lg border border-mail-border bg-mail-surface px-3 py-1.5 text-sm text-mail-text disabled:opacity-70"
            >
              {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          {activeBackup && activeBackup.active && (
            <div className="bg-mail-bg rounded-lg p-3 space-y-2" data-testid="backup-all-progress">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Loader size={14} className="text-mail-accent-text animate-spin flex-shrink-0" />
                    <span className="text-xs font-semibold text-mail-text truncate">
                      {t('settings.backup.schedule.backingUpAccount', { email: pa(backupEmail, 'email') })}
                    </span>
                  </div>
                  {queue.length > 0 && (
                    <div className="text-xs text-mail-text-muted">{t('settings.backup.status.waitingOthers', { count: queue.length })}</div>
                  )}
                </div>
                <Button variant="secondary" size="sm" className="text-xs" data-testid="backup-stop" onClick={() => backupScheduler.stopAll()}>
                  {t('settings.backup.status.stop')}
                </Button>
              </div>
              {/* The account's own card lists the open folders. */}
              <BackupRun compact run={activeBackup} barTestId="backup-all-bar" />
            </div>
          )}
          <button
            data-testid="backup-all-button"
            onClick={() => {
              console.log('[backup] Back up all clicked, queuing', visibleAccounts.length, 'accounts');
              for (const account of visibleAccounts) {
                backupScheduler.triggerManualBackup(account.id);
              }
            }}
            disabled={activeBackup?.active || queue.length > 0}
            className="w-full bg-mail-accent/10 text-mail-accent-text rounded-lg px-4 py-2.5 text-sm font-semibold hover:bg-mail-accent/20 transition-colors flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {activeBackup?.active ? (
              <>
                <Loader size={16} className="animate-spin" />
                {t('settings.backup.schedule.backupProgress')}
              </>
            ) : (
              <>
                <HardDrive size={16} />
                {t('settings.backup.schedule.backUpAllAccountsNow')}
              </>
            )}
          </button>
        </div>
      </div>

      {/* Per-Account Cards */}
      {visibleAccounts.length > 0 ? (
        visibleAccounts.map(account => (
          <BackupAccountCard
            key={account.id}
            ref={el => { cardRefs.current[account.id] = el; }}
            account={account}
            isPaidUser={isPaidUser}
            globalEnabled={backupGlobalEnabled}
            highlighted={highlightedId === account.id}
            onUpgrade={onUpgrade}
            onChooseFolder={onChooseFolder}
          />
        ))
      ) : (
        <div className="settings-section text-center">
          <h4 className="font-semibold text-mail-text mb-2">{t('common.noAccountsConfigured')}</h4>
          <p className="text-sm text-mail-text-muted">
            {t('settings.backup.schedule.addEmailAccountFirstThen')}
          </p>
        </div>
      )}

      <div className="settings-section" data-testid="backup-questions">
        <h4 className="font-semibold text-mail-text">{t('settings.backup.questions.title')}</h4>
        {['unplug', 'deleted', 'space', 'open'].map(q => (
          <details key={q} className="settings-editor-details">
            <summary>{t(`settings.backup.questions.${q}`)}</summary>
            <p className="text-sm text-mail-text-muted">
              {t(`settings.backup.questions.${q}Answer`, {
                everywhere: t('rowMenu.deleteEverywhere'), backup: t('rowMenu.deleteBackup'),
                archive: t('settings.backup.mode.archive'), freeUp: t('settings.backup.mode.freeUp'),
                where: t('settings.mailLocation.whereMailStored'), settings: t('settings.backup.backupSettings'),
              })}
            </p>
          </details>
        ))}
      </div>
    </div>
  );
}
