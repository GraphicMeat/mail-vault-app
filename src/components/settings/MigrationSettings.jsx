import React, { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import {
  ArrowRight, ArrowLeftRight, Check, CheckCircle2, Circle,
  Loader, XCircle, AlertCircle, AlertTriangle, Folder, Lock,
  ChevronDown, ChevronRight, X, Play, Pause, Loader2
} from 'lucide-react';
import { useSettingsStore, getAccountInitial, getAccountColor, hasPremiumAccess } from '../../stores/settingsStore.js';
import { useMailStore } from '../../stores/mailStore.js';
import { useAccountStore } from '../../stores/accountStore.js';
import * as api from '../../services/api.js';
import { migrationManager } from '../../services/migrationManager.js';
import { formatDateTime } from '../../utils/dateFormat.js';
import { usePremiumPriceBlurb } from '../../hooks/usePremiumPricing.js';
import { decodeImapUtf7 } from '../../utils/imapUtf7';
import { t, useT  } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { SettingsPageLayout } from '../ui/SettingsForm';
import { formatCount } from '../../utils/formatCount';
import { useAccountImage } from '../../hooks/useAccountImages';
import { AccountAvatar } from '../ui/AccountAvatar';
import { isJmapAccount } from '../../services/providerKind.js';

function formatDuration(secs) {
  if (!secs || secs < 1) return '< 1s';
  if (secs < 60) return '< 1 min';
  if (secs < 3600) return t('settings.migration.min', { Math: Math.floor(secs / 60) });
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return m > 0 ? t('settings.migration.hM', { h, m }) : t('settings.migration.h', { h });
}

function getTransport(account) {
  return account?.oauth2Transport === 'graph' ? 'graph' : 'imap';
}

const stepAnimation = {
  initial: { opacity: 0, x: 20 },
  animate: { opacity: 1, x: 0 },
  exit: { opacity: 0, x: -20 },
  transition: { duration: 0.15 },
};

const STEP_LABELS = ['settings.migration.source', 'settings.migration.destination', 'settings.migration.folders', 'settings.storage.confirm'];

function StepIndicator({ step }) {
  return (
    <div className="flex items-center mb-6">
      {STEP_LABELS.map((label, i) => {
        const stepNum = i + 1;
        const isCompleted = stepNum < step;
        const isCurrent = stepNum === step;
        return (
          <div key={label} className="flex items-center flex-1 last:flex-none">
            <div className="flex flex-col items-center">
              <div
                className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-semibold ${
                  isCompleted || isCurrent
                    ? 'bg-mail-accent-fill text-white'
                    : 'bg-mail-border text-mail-text-muted'
                }`}
              >
                {isCompleted ? <Check size={14} /> : stepNum}
              </div>
              <span className={`text-xs mt-1 ${isCurrent ? 'text-mail-text font-medium' : 'text-mail-text-muted'}`}>
                {t(label)}
              </span>
            </div>
            {i < STEP_LABELS.length - 1 && (
              <div className={`h-0.5 flex-1 mx-2 ${stepNum < step ? 'bg-mail-accent' : 'bg-mail-border'}`} />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** An account's avatar here: its picture, else its initial on its colour. */
function MigrationAvatar({ account, accountColors, className }) {
  const image = useAccountImage(account);
  return <AccountAvatar className={className} color={getAccountColor(accountColors, account)} initial={getAccountInitial(account)} image={image} />;
}

function AccountRow({ account, selected, disabled, disabledLabel, accountColors, onClick }) {
  const t = useT();
  const transport = getTransport(account);

  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      disabled={disabled} aria-pressed={selected}
      className={`w-full border rounded-lg p-3 flex items-center gap-3 transition-colors ${
        disabled
          ? 'opacity-50 cursor-not-allowed border-mail-border bg-mail-surface'
          : selected
            ? 'border-mail-accent bg-mail-accent/5 cursor-pointer'
            : 'border-mail-border bg-mail-surface cursor-pointer hover:border-mail-accent/50 hover:bg-mail-surface-hover'
      }`}
    >
      <MigrationAvatar account={account} accountColors={accountColors}
        className="w-8 h-8 rounded-full flex items-center justify-center text-white text-sm font-bold flex-shrink-0" />
      <span className="text-sm text-mail-text flex-1 min-w-0 break-words text-left"><Private kind="email">{account.email}</Private></span>
      {disabledLabel && (
        <span className="text-xs text-mail-text-muted">{disabledLabel}</span>
      )}
      <span className="text-xs px-1.5 py-0.5 rounded bg-mail-border text-mail-text-muted">
        {transport === 'graph' ? t('settings.migration.graph') : t(isJmapAccount(account) ? 'account.protocolJmap' : 'account.protocolImap')}
      </span>
    </button>
  );
}

export default function MigrationSettings({ onUpgrade }) {
  const t = useT();
  const priceBlurb = usePremiumPriceBlurb();
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const isPaidUser = hasPremiumAccess(billingProfile);
  const activeMigration = useSettingsStore(s => s.activeMigration);
  const migrationHistory = useSettingsStore(s => s.migrationHistory);
  const incompleteMigration = useSettingsStore(s => s.incompleteMigration);
  const rawAccounts = useAccountStore(s => s.accounts);
  const accountColors = useSettingsStore(s => s.accountColors);
  const getOrderedAccounts = useSettingsStore(s => s.getOrderedAccounts);
  const accounts = getOrderedAccounts(rawAccounts);
  const folderCounts = useSettingsStore(s => s.migrationFolderCounts);
  const clearFolderCounts = useSettingsStore(s => s.clearMigrationFolderCounts);

  // Wizard state
  const [step, setStep] = useState(1);
  const [sourceAccount, setSourceAccount] = useState(null);
  const [destAccount, setDestAccount] = useState(null);
  const [folderMappings, setFolderMappings] = useState([]);
  const [selectedFolders, setSelectedFolders] = useState(new Set());
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [starting, setStarting] = useState(false);
  const [includeLocalArchive, setIncludeLocalArchive] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [error, setError] = useState(null);

  // Auto-select dest when only 1 other account
  useEffect(() => {
    if (step === 2 && sourceAccount && accounts.length === 2) {
      const other = accounts.find(a => a.id !== sourceAccount.id);
      if (other) setDestAccount(other);
    }
  }, [step, sourceAccount, accounts]);

  // Load folder mappings on step 3
  useEffect(() => {
    if (step !== 3 || !sourceAccount || !destAccount) return;
    let cancelled = false;
    setLoadingFolders(true);
    setError(null);

    api.getFolderMappings(sourceAccount, destAccount, getTransport(sourceAccount), getTransport(destAccount))
      .then((mappings) => {
        if (cancelled) return;
        setFolderMappings(mappings || []);
        setSelectedFolders(new Set((mappings || []).map((_, i) => i)));
        // Trigger background folder email counting
        clearFolderCounts();
        api.countMigrationFolders(sourceAccount, getTransport(sourceAccount), mappings || []).catch(() => {});
      })
      .catch((err) => {
        if (!cancelled) setError(t('settings.migration.failedLoadFolders') + (err.message || err));
      })
      .finally(() => {
        if (!cancelled) setLoadingFolders(false);
      });

    return () => { cancelled = true; };
  }, [step, sourceAccount, destAccount]);

  const toggleFolder = useCallback((index) => {
    setSelectedFolders(prev => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }, []);

  const toggleAllFolders = useCallback(() => {
    setSelectedFolders(prev => {
      if (prev.size === folderMappings.length) return new Set();
      return new Set(folderMappings.map((_, i) => i));
    });
  }, [folderMappings]);

  const selectedMappings = folderMappings.filter((_, i) => selectedFolders.has(i));
  // Use live folder counts from background counting events, fall back to mapping email_count
  const totalEmails = selectedMappings.reduce((sum, m) => {
    const live = folderCounts?.[m.source_path];
    const count = live ? (live.count || 0) : (m.email_count || 0);
    return sum + count;
  }, 0);
  const isCounting = Object.values(folderCounts || {}).some(v => v?.counting);
  const etaMinutes = Math.ceil(totalEmails * 1.5 / 60);

  const handleStartMigration = useCallback(async () => {
    if (!sourceAccount || !destAccount || selectedMappings.length === 0) return;
    setStarting(true);
    setError(null);
    useSettingsStore.getState().clearMigrationLogEntries();
    // Both accounts' tokens are the daemon's to send, refreshed when due.
    try {
      await api.startMigration(
        sourceAccount, destAccount,
        getTransport(sourceAccount), getTransport(destAccount),
        selectedMappings.map(m => ({ ...m, email_count: folderCounts?.[m.source_path]?.count ?? m.email_count ?? 0 })),
        includeLocalArchive
      );
    } catch (err) {
      setError(t('settings.migration.failedStartMigration') + (err.message || err));
    } finally {
      setStarting(false);
    }
  }, [sourceAccount, destAccount, selectedMappings, includeLocalArchive, folderCounts]);

  const handlePause = useCallback(async () => {
    console.log('[migration] handlePause called, invoking api.pauseMigration()');
    try {
      await api.pauseMigration();
      console.log('[migration] pauseMigration() succeeded');
      // If migration isn't actively running (no new events arrive to set status='paused'),
      // update the store directly so UI reflects the pause
      setTimeout(() => {
        const current = useSettingsStore.getState().activeMigration;
        if (current && current.status !== 'paused') {
          useSettingsStore.getState().setActiveMigration({ ...current, status: 'paused' });
        }
      }, 3000);
    } catch (e) {
      console.error('[migration] Pause failed:', e);
      setError(t('settings.migration.failedPauseMigration') + (e.message || e));
    }
  }, []);

  const [cancelRemoving, setCancelRemoving] = useState(false);
  const [cancelRemoveError, setCancelRemoveError] = useState(null);

  const handleCancel = useCallback(async (choice) => {
    console.log('[migration] handleCancel called with choice:', choice);
    if (choice === 'remove') {
      setCancelRemoving(true);
      setCancelRemoveError(null);
      try {
        // Stops the run itself, then waits for it: cancelling here as well would race it.
        const dest = accounts.find(a => a.email === activeMigration?.dest_email);
        if (!dest) {
          await api.cancelMigration();
          throw new Error(t('settings.migration.removalFailed'));
        }
        await api.removeMigratedEmails(dest, getTransport(dest));
      } catch (err) {
        setCancelRemoveError(err.message || t('settings.migration.removalFailed'));
        setCancelRemoving(false);
        return; // Keep dialog open so user sees the error
      }
      setCancelRemoving(false);
    } else {
      try {
        await api.cancelMigration();
        console.log('[migration] cancelMigration() succeeded');
      } catch (e) {
        console.error('[migration] Cancel failed:', e);
        setError(t('settings.migration.failedCancelMigration') + (e.message || e));
      }
    }
    await api.clearMigrationState();
    useSettingsStore.getState().clearActiveMigration();
    useSettingsStore.getState().clearIncompleteMigration();
    setShowCancelConfirm(false);
  }, [activeMigration, accounts]);

  const handleResume = useCallback(async (srcAccount, dstAccount) => {
    setError(null);
    try {
      await api.resumeMigration(srcAccount, dstAccount, getTransport(srcAccount), getTransport(dstAccount));
    } catch (err) {
      setError(t('settings.migration.failedResumeMigration') + (err.message || err));
    }
  }, []);

  const handleDone = useCallback(() => {
    // Refresh destination account so migrated emails/folders appear
    const destId = activeMigration?.dest_email;
    const destAcc = accounts.find(a => a.email === destId);
    if (destAcc) {
      const { setActiveAccount } = useMailStore.getState();
      // Trigger a full reload by re-activating the destination account
      setActiveAccount(destAcc.id);
    }
    useSettingsStore.getState().clearActiveMigration();
    // What was not copied stays on offer.
    migrationManager.checkForIncompleteMigration();
    setStep(1);
    setSourceAccount(null);
    setDestAccount(null);
    setFolderMappings([]);
    setSelectedFolders(new Set());
    setIncludeLocalArchive(false);
  }, [activeMigration, accounts]);

  const canGoNext = step === 1 ? !!sourceAccount
    : step === 2 ? !!destAccount
    : step === 3 ? selectedFolders.size > 0
    : true;

  // Determine view: progress, completion, or wizard
  // The cancel dialog lives in the progress view: it stays while the removal it started runs, or failed.
  const isRunning = activeMigration && (['running', 'paused', 'rate_limited'].includes(activeMigration.status) || showCancelConfirm);
  const isCompleted = activeMigration && !isRunning && (activeMigration.status === 'completed' || activeMigration.status === 'failed' || activeMigration.status === 'cancelled');

  // ---- Premium gate ----
  const mainContent = (
    <SettingsPageLayout>
      {/* Error display */}
      {error && (
        <div className="bg-mail-danger/10 border border-mail-danger/30 rounded-lg p-3 flex items-start gap-2">
          <AlertCircle size={16} className="text-mail-danger mt-0.5 flex-shrink-0" />
          <p className="text-sm text-mail-danger">{error}</p>
        </div>
      )}

      {/* Resume banner */}
      {incompleteMigration && !activeMigration && (
        <div className="bg-mail-warning/10 border border-mail-warning/30 rounded-lg p-4">
          <div className="flex items-start gap-3">
            <AlertCircle size={20} className="text-mail-warning mt-0.5 flex-shrink-0" />
            <div className="flex-1">
              <p className="text-sm text-mail-text mb-3">
                {t('settings.migration.incompleteFoldersCompleted', { completed: (incompleteMigration.folder_mappings || []).filter(f => f.status === 'completed').length, total: incompleteMigration.folder_mappings?.length || 0 })}
              </p>
              {showDiscardConfirm ? (
                <div className="bg-mail-surface rounded-lg p-3">
                  <p className="text-sm text-mail-text mb-3">{t('settings.migration.discardIncompleteMigrationProgressWill')}</p>
                  <div className="flex gap-2">
                    <button
                      onClick={() => {
                        migrationManager.discardIncompleteMigration();
                        setShowDiscardConfirm(false);
                      }}
                      className="text-sm text-mail-danger hover:text-mail-danger/80"
                    >
                      {t('common.discard')}
                    </button>
                    <Button variant="ghost" size="sm" className="p-0"
                      onClick={() => setShowDiscardConfirm(false)}
                    >
                      {t('settings.migration.keep')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => {
                      const src = accounts.find(a => a.email === incompleteMigration.source_email);
                      const dst = accounts.find(a => a.email === incompleteMigration.dest_email);
                      if (src && dst) handleResume(src, dst);
                    }}
                    className="bg-mail-accent-fill text-white rounded-lg px-4 py-2 text-sm font-semibold"
                  >
                    {t('settings.migration.resumeMigration')}
                  </button>
                  <Button variant="ghost" size="sm" className="p-0"
                    onClick={() => setShowDiscardConfirm(true)}
                  >
                    {t('common.discard')}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main view router */}
      {isRunning ? (
        <ProgressView
          migration={activeMigration}
          accounts={accounts}
          accountColors={accountColors}
          onPause={handlePause}
          onResume={handleResume}
          onCancel={() => { setShowCancelConfirm(true); setCancelRemoveError(null); }}
          showCancelConfirm={showCancelConfirm}
          onConfirmCancel={handleCancel}
          onCancelCancel={() => { if (!cancelRemoving) setShowCancelConfirm(false); }}
          cancelRemoving={cancelRemoving}
          cancelRemoveError={cancelRemoveError}
        />
      ) : isCompleted ? (
        <CompletionView migration={activeMigration} accounts={accounts} onRetry={handleResume} onDone={handleDone} />
      ) : (
        <>
          {/* Wizard */}
          <StepIndicator step={step} />

          {/* Server-only explanation */}
          {step === 1 && (
            <div className="bg-mail-surface/50 border border-mail-border rounded-lg p-3 mb-2">
              <p className="text-xs text-mail-text-muted">
                {t('settings.migration.copiesEmailsBetweenServers')}
              </p>
            </div>
          )}

          <AnimatePresence mode="wait">
            {step === 1 && (
              <motion.div key="step1" {...stepAnimation}>
                <h4 className="text-sm font-semibold text-mail-text mb-1">{t('settings.migration.selectSourceAccount')}</h4>
                <p className="text-xs text-mail-text-muted mb-4">{t('settings.migration.chooseAccountMigrateEmails')}</p>
                <div className="space-y-2">
                  {accounts.map(account => (
                    <AccountRow
                      key={account.id}
                      account={account}
                      selected={sourceAccount?.id === account.id}
                      accountColors={accountColors}
                      onClick={() => setSourceAccount(account)}
                    />
                  ))}
                </div>
              </motion.div>
            )}

            {step === 2 && (
              <motion.div key="step2" {...stepAnimation}>
                <h4 className="text-sm font-semibold text-mail-text mb-1">{t('settings.migration.selectDestinationAccount')}</h4>
                <p className="text-xs text-mail-text-muted mb-4">{t('settings.migration.chooseWhereMigrateEmails')}</p>
                <div className="space-y-2">
                  {accounts.map(account => (
                    <AccountRow
                      key={account.id}
                      account={account}
                      selected={destAccount?.id === account.id}
                      disabled={sourceAccount?.id === account.id}
                      disabledLabel={sourceAccount?.id === account.id ? `(${t('settings.migration.source')})` : null}
                      accountColors={accountColors}
                      onClick={() => setDestAccount(account)}
                    />
                  ))}
                </div>
              </motion.div>
            )}

            {step === 3 && (
              <motion.div key="step3" {...stepAnimation}>
                <h4 className="text-sm font-semibold text-mail-text mb-1">{t('settings.migration.selectFoldersMigrate')}</h4>
                <p className="text-xs text-mail-text-muted mb-4">{t('settings.migration.allFoldersSelectedDefault')}</p>

                {loadingFolders ? (
                  <div className="flex items-center justify-center py-12">
                    <Loader size={24} className="animate-spin text-mail-accent-text" />
                  </div>
                ) : (
                  <>
                    <div className="flex items-center gap-2 mb-3">
                      <input
                        aria-label={t('settings.migration.selectAll')}
                        type="checkbox"
                        checked={selectedFolders.size === folderMappings.length && folderMappings.length > 0}
                        onChange={toggleAllFolders}
                        className="w-4 h-4 rounded border-mail-border accent-[var(--mail-accent)]"
                      />
                      <span className="text-sm text-mail-text">{t('settings.migration.selectAll')}</span>
                      <span className="text-xs text-mail-text-muted ml-auto">{t('common.folderCount', { count: folderMappings.length })}</span>
                    </div>
                    {/* Eight rows and a half: the cut row shows that the list scrolls. */}
                    <div className="max-h-[21.25rem] overflow-y-auto space-y-1">
                      {folderMappings.map((mapping, i) => {
                        const depth = (mapping.source_path || '').split('/').length - 1;
                        const isSelected = selectedFolders.has(i);
                        return (
                          <label
                            key={i}
                            className={`flex items-center gap-2 p-2 rounded-lg cursor-pointer hover:bg-mail-surface-hover ${
                              isSelected ? 'text-mail-text' : 'text-mail-text-muted'
                            }`}
                            style={{ paddingLeft: `${8 + depth * 24}px` }}
                          >
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleFolder(i)}
                              className="w-4 h-4 rounded border-mail-border accent-[var(--mail-accent)]"
                            />
                            <Folder size={16} className="flex-shrink-0" />
                            <span className="text-sm flex-1">{mapping.source_name || mapping.source_path}</span>
                            {folderCounts[mapping.source_path] ? (
                              <span className="text-xs text-mail-text-muted bg-mail-border px-1.5 py-0.5 rounded">
                                {folderCounts[mapping.source_path].counting
                                  ? t('settings.migration.counting', { folderCounts: folderCounts[mapping.source_path].count })
                                  : t('settings.migration.emails2', { folderCounts: folderCounts[mapping.source_path].count })
                                }
                              </span>
                            ) : mapping.email_count != null ? (
                              <span className="text-xs text-mail-text-muted bg-mail-border px-1.5 py-0.5 rounded">
                                {mapping.email_count}
                              </span>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>
                  </>
                )}
              </motion.div>
            )}

            {step === 4 && (
              <motion.div key="step4" {...stepAnimation}>
                <h4 className="text-sm font-semibold text-mail-text mb-4">{t('settings.migration.reviewMigration')}</h4>

                {/* Summary card */}
                <div className="bg-mail-surface rounded-lg p-4 space-y-3 mb-4">
                  <SummaryRow label={t('settings.migration.source')} account={sourceAccount} accountColors={accountColors} />
                  <SummaryRow label={t('settings.migration.destination')} account={destAccount} accountColors={accountColors} />
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-mail-text-muted">{t('settings.migration.folders')}</span>
                    <span className="text-mail-text">{t('common.folderCount', { count: selectedMappings.length })}</span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-mail-text-muted">{t('settings.migration.emails')}</span>
                    <span className="text-mail-text">
                      {isCounting ? t('settings.migration.emailsCounting', { totalEmails: formatCount(totalEmails) }) : t('settings.migration.emailsApprox', { totalEmails: formatCount(totalEmails) })}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-mail-text-muted">{t('settings.migration.estimatedTime')}</span>
                    <span className="text-mail-text">{t('settings.migration.approxMinutes', { etaMinutes })}</span>
                  </div>
                </div>

                {getTransport(destAccount) === 'graph' && (
                  <div className="bg-mail-warning/10 border border-mail-warning/30 rounded-lg p-3 mb-4 flex items-start gap-2">
                    <AlertCircle size={16} className="text-mail-warning mt-0.5 flex-shrink-0" />
                    <p className="text-sm text-mail-text">{t('settings.migration.outlookShowsDrafts')}</p>
                  </div>
                )}

                {/* Include local archive option */}
                <div className="bg-mail-surface rounded-lg p-3 mb-4">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeLocalArchive}
                      onChange={(e) => setIncludeLocalArchive(e.target.checked)}
                      className="mt-0.5 accent-mail-accent"
                    />
                    <div>
                      <span className="text-sm text-mail-text font-medium">{t('settings.migration.includeEmailsVault')}</span>
                      <p className="text-xs text-mail-text-muted mt-0.5">
                        {t('settings.migration.alsoUploadEmlFilesVault')}
                      </p>
                    </div>
                  </label>
                </div>

                {/* Folder mapping table */}
                <div className="max-h-60 overflow-y-auto">
                  <div className="grid grid-cols-[1fr_auto_1fr] gap-2 text-xs text-mail-text-muted font-medium mb-2 px-2">
                    <span>{t('settings.migration.sourceFolder')}</span>
                    <span />
                    <span>{t('settings.migration.destinationFolder')}</span>
                  </div>
                  {selectedMappings.map((mapping, i) => (
                    <div key={i} className="grid grid-cols-[1fr_auto_1fr] gap-2 items-center text-sm px-2 py-1.5 rounded hover:bg-mail-surface-hover">
                      <span className="text-mail-text truncate">{decodeImapUtf7(mapping.source_path)}</span>
                      <ArrowRight size={14} className="text-mail-text-muted flex-shrink-0" />
                      <span className="min-w-0 text-mail-text flex items-center gap-1">
                        <span className="truncate">{mapping.dest_path}</span>
                        {mapping.auto_create && (
                          <span className="text-mail-success text-xs">{t('settings.migration.plusNew')}</span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Navigation buttons */}
          <div className="flex items-center justify-between pt-4">
            {step > 1 ? (
              <Button variant="secondary" className="bg-transparent" data-nav-back=""
                onClick={() => setStep(s => s - 1)}
              >
                {t('common.back')}
              </Button>
            ) : <div />}
            <button
              onClick={step === 4 ? handleStartMigration : () => setStep(s => s + 1)}
              disabled={!canGoNext || starting}
              className={`bg-mail-accent-fill text-white rounded-lg px-4 py-2 text-sm font-semibold transition-colors ${
                !canGoNext || starting ? 'opacity-50 cursor-not-allowed' : 'hover:bg-mail-accent-hover'
              }`}
            >
              {starting ? (
                <span className="flex items-center gap-2">
                  <Loader size={14} className="animate-spin" />
                  {t('settings.migration.starting')}
                </span>
              ) : step === 4 ? t('settings.migration.startMigration') : t('common.next')}
            </button>
          </div>
        </>
      )}

      {/* Migration History */}
      <div className="mt-6">
        <h4 className="text-sm font-semibold text-mail-text mb-3">{t('settings.migration.migrationHistory')}</h4>
        {migrationHistory.length > 0 ? (
          <div className="space-y-2">
            {migrationHistory.map((entry) => (
              <div key={entry.id} className="bg-mail-surface rounded-lg p-3 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1 text-sm">
                    <span className="truncate"><Private kind="email">{entry.sourceEmail}</Private></span>
                    <ArrowRight size={14} className="text-mail-text-muted flex-shrink-0" />
                    <span className="truncate"><Private kind="email">{entry.destEmail}</Private></span>
                  </div>
                  <div className="text-xs text-mail-text-muted mt-0.5">
                    {formatDateTime(entry.completedAt)}
                  </div>
                </div>
                <div className="text-right flex-shrink-0">
                  <div className="text-sm font-semibold text-mail-text">{t('common.emailCount', { count: entry.migratedEmails })}</div>
                  <div className="text-xs text-mail-text-muted">{formatDuration(entry.duration)}</div>
                </div>
                <StatusBadge status={entry.status === 'failed' && (entry.migratedEmails > 0 || entry.skippedEmails > 0) ? 'partial' : entry.status} />
              </div>
            ))}
          </div>
        ) : (
          <div className="text-center py-8">
            <h5 className="text-sm font-semibold text-mail-text mb-1">{t('settings.migration.noMigrationsYet')}</h5>
            <p className="text-xs text-mail-text-muted max-w-[280px] mx-auto">
              {t('settings.migration.selectSourceDestinationAccountMove')}
            </p>
          </div>
        )}
      </div>
    </SettingsPageLayout>
  );

  if (!isPaidUser) {
    return (
      <SettingsPageLayout spaced={false}>
        <section className="settings-feature-gate">
          <ArrowLeftRight size={32} className="text-mail-accent-text" />
          <h3 className="text-lg font-semibold text-mail-text">{t('common.premiumFeature')}</h3>
          <p className="text-sm text-mail-text-muted max-w-md">{t('settings.migration.mailboxMigrationLetsMoveEmails')}</p>
          {priceBlurb && <p className="text-xs text-mail-text-muted">{priceBlurb}</p>}
          {onUpgrade && <Button variant="primary" onClick={onUpgrade}>{t('common.upgrade')}</Button>}
        </section>
      </SettingsPageLayout>
    );
  }

  return mainContent;
}

function SummaryRow({ label, account, accountColors }) {
  if (!account) return null;
  return (
    <div className="flex items-center justify-between">
      <span className="text-sm text-mail-text-muted">{label}</span>
      <div className="flex items-center gap-2">
        <MigrationAvatar account={account} accountColors={accountColors}
          className="w-6 h-6 rounded-full flex items-center justify-center text-white text-xs font-bold" />
        <span className="text-sm text-mail-text"><Private kind="email">{account.email}</Private></span>
      </div>
    </div>
  );
}

function StatusBadge({ status }) {
  const t = useT();
  const styles = {
    completed: 'text-mail-success bg-mail-success/10',
    partial: 'text-mail-warning bg-mail-warning/10',
    failed: 'text-mail-danger bg-mail-danger/10',
    cancelled: 'text-mail-text-muted bg-mail-border',
  };
  const labels = { completed: t('settings.migration.completed'), partial: t('settings.migration.notEverythingCopied'), failed: t('settings.migration.failed'), cancelled: t('settings.migration.cancelled') };
  return (
    <span className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full ${styles[status] || styles.cancelled}`}>
      {status === 'partial' && <AlertTriangle size={12} className="flex-shrink-0" />}
      {labels[status] || status}
    </span>
  );
}

function LiveLogSection() {
  const t = useT();
  const logEntries = useSettingsStore(s => s.migrationLogEntries);
  const [expanded, setExpanded] = useState(true);
  const containerRef = useRef(null);
  const [autoScroll, setAutoScroll] = useState(true);

  useEffect(() => {
    if (autoScroll && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [logEntries, autoScroll]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
    setAutoScroll(atBottom);
  };

  return (
    <div className="border border-mail-border rounded-lg">
      <button onClick={() => setExpanded(!expanded)} className="w-full p-2 text-sm text-mail-text-muted flex items-center gap-1">
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        {t('settings.migration.liveLog')}
      </button>
      {expanded && (
        <div ref={containerRef} onScroll={handleScroll} className="max-h-48 overflow-y-auto font-mono text-xs p-2 space-y-1">
          {logEntries.length === 0 ? (
            <p className="text-mail-text-muted italic">{t('settings.migration.logEntriesWillAppearHere')}</p>
          ) : (
            logEntries.map((entry, i) => (
              <div key={i} className="flex items-center gap-1 text-mail-text-muted whitespace-nowrap">
                <span>{entry.timestamp}</span>
                <span className="text-mail-text"><Private kind="name">{entry.sender}</Private></span>
                <span>--</span>
                <span className="text-mail-text truncate"><Private kind="text">{entry.subject}</Private></span>
                {entry.status === 'ok' && <Check size={12} className="text-mail-success flex-shrink-0" />}
                {entry.status === 'skipped' && <ArrowRight size={12} className="text-mail-text-muted flex-shrink-0" />}
                {entry.status === 'failed' && <X size={12} className="text-mail-danger flex-shrink-0" />}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function RateLimitCountdown({ initialSeconds }) {
  const t = useT();
  const [seconds, setSeconds] = useState(initialSeconds);
  useEffect(() => { setSeconds(initialSeconds); }, [initialSeconds]);
  useEffect(() => {
    if (seconds <= 0) return;
    const timer = setTimeout(() => setSeconds(s => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [seconds]);
  if (seconds <= 0) return null;
  return <p className="text-xs text-mail-warning font-semibold">{t('settings.migration.rateLimitedRetryingIn', { seconds })}</p>;
}

function ProgressView({ migration, accounts, accountColors, onPause, onResume, onCancel, showCancelConfirm, onConfirmCancel, onCancelCancel, cancelRemoving, cancelRemoveError }) {
  const t = useT();
  const isPaused = migration.status === 'paused';
  const [isPausing, setIsPausing] = useState(false);
  const srcAccount = accounts.find(a => a.email === migration.source_email);
  const dstAccount = accounts.find(a => a.email === migration.dest_email);

  // Clear isPausing when status changes to paused, or after 5s timeout
  useEffect(() => {
    if (isPaused) setIsPausing(false);
  }, [isPaused]);
  useEffect(() => {
    if (!isPausing) return;
    const t = setTimeout(() => setIsPausing(false), 5000);
    return () => clearTimeout(t);
  }, [isPausing]);

  const handled = (migration.migrated_emails || 0) + (migration.skipped_emails || 0) + (migration.failed_emails || 0);
  const totalTarget = Math.max(migration.total_emails || 0, handled);
  const percent = migration.total_emails ? Math.min(100, Math.round((handled / totalTarget) * 100)) : 0;
  const elapsedSecs = migration.elapsed_seconds || 0;
  const etaMinutes = handled > 0 && migration.total_emails
    ? Math.ceil((totalTarget - handled) * (elapsedSecs / handled) / 60)
    : null;

  return (
    <div className="space-y-4">
      {/* Header: source -> dest */}
      <div className="flex items-center gap-3">
        {srcAccount && (
          <div className="flex items-center gap-2">
            <MigrationAvatar account={srcAccount} accountColors={accountColors}
              className="w-6 h-6 rounded-full flex items-center justify-center text-white text-xs font-bold" />
            <span className="text-sm text-mail-text"><Private kind="email">{srcAccount.email}</Private></span>
          </div>
        )}
        <ArrowRight size={16} className="text-mail-text-muted flex-shrink-0" />
        {dstAccount && (
          <div className="flex items-center gap-2">
            <MigrationAvatar account={dstAccount} accountColors={accountColors}
              className="w-6 h-6 rounded-full flex items-center justify-center text-white text-xs font-bold" />
            <span className="text-sm text-mail-text"><Private kind="email">{dstAccount.email}</Private></span>
          </div>
        )}
        <StatusBadge status={isPaused ? 'paused' : 'running'} />
      </div>

      {/* Progress bar */}
      <div>
        <div className="h-2 rounded-full bg-mail-border">
          <div
            className="h-2 rounded-full bg-mail-accent transition-all duration-300"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="flex items-center justify-between mt-1">
          <span className="text-xs text-mail-text-muted">
            {t('settings.migration.emailsProgressPercent', { migrated: handled, totalTarget, percent })}
          </span>
          {etaMinutes != null && (
            <span className="text-xs text-mail-text-muted">
              {t('settings.migration.etaMinutes', { etaMinutes })}
            </span>
          )}
        </div>
      </div>

      {/* Rate limit countdown */}
      {migration.status === 'rate_limited' && migration.rate_limit_remaining > 0 && (
        <RateLimitCountdown initialSeconds={migration.rate_limit_remaining} />
      )}

      {/* Current folder */}
      {migration.current_folder && (
        <div>
          <p className="text-sm text-mail-text">{t('settings.migration.currentFolder', { folder: decodeImapUtf7(migration.current_folder) })}</p>
        </div>
      )}

      {/* Live log */}
      <LiveLogSection />

      {/* Folder checklist */}
      {migration.folders && migration.folders.length > 0 && (
        <div className="max-h-48 overflow-y-auto space-y-1">
          {migration.folders.map((folder, i) => {
            const migrationPaused = migration.status === 'paused';
            let Icon = Circle;
            let iconClass = 'text-mail-border';
            if (folder.status === 'completed') { Icon = CheckCircle2; iconClass = 'text-mail-success'; }
            else if (folder.status === 'in_progress') {
              if (migrationPaused) { Icon = Pause; iconClass = 'text-mail-warning'; }
              else { Icon = Loader; iconClass = 'text-mail-accent-text animate-spin'; }
            }
            else if (folder.status === 'failed') { Icon = XCircle; iconClass = 'text-mail-danger'; }

            const folderName = decodeImapUtf7(folder.source_path || folder.name || folder.dest_path) || t('insights.unknown');

            return (
              <div key={i} className="flex items-center gap-2 text-sm py-1">
                <Icon size={16} className={iconClass} />
                <span className="flex-1 text-mail-text truncate">{folderName}</span>
                <span className="text-xs text-mail-text-muted">
                  {folder.status === 'in_progress'
                    ? migration.folder_progress || `0/${folder.email_count || 0}`
                    : folder.status === 'failed'
                      ? t('settings.migration.failed2', { folder: folder.failed || 0 })
                      : `${folder.email_count || 0}`}
                </span>
                {folder.skipped > 0 && (
                  <span className="text-xs text-mail-text-muted">{t('settings.migration.duplicatesSkippedParen', { count: folder.skipped })}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Action buttons */}
      <div className="flex items-center gap-3 pt-2">
        {isPaused ? (
          <button
            onClick={() => {
              if (srcAccount && dstAccount) onResume(srcAccount, dstAccount);
            }}
            className="bg-mail-accent-fill text-white rounded-lg px-4 py-2 text-sm font-semibold flex items-center gap-2"
          >
            <Play size={14} /> {t('common.resume')}
          </button>
        ) : isPausing ? (
          <button disabled className="bg-mail-surface border border-mail-border rounded-lg px-4 py-2 text-sm font-semibold opacity-70 flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" /> {t('settings.migration.pausing')}
          </button>
        ) : (
          <Button
            onClick={() => { setIsPausing(true); onPause(); }}
            className="bg-mail-warning-tint text-mail-warning font-semibold hover:bg-mail-warning/20"
          >
            <Pause size={14} /> {t('settings.migration.pause')}
          </Button>
        )}
        <Dialog
          open={showCancelConfirm}
          onClose={onCancelCancel}
          role="alertdialog"
          size="sm"
          panelBg="bg-mail-surface"
          title={t('settings.migration.cancelMigration')}
          description={t('settings.migration.cancelHint')}
          footer={
            <div className="flex items-center gap-2 w-full">
              <Button variant="secondary" size="sm" onClick={() => onConfirmCancel('keep')} disabled={cancelRemoving}>{t('settings.migration.keepEmails')}</Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => onConfirmCancel('remove')}
                loading={cancelRemoving}
              >
                {t('settings.migration.removeEmails')}
              </Button>
              <Button variant="ghost" size="sm" onClick={onCancelCancel} className="ml-auto" data-autofocus>{t('settings.migration.goBack')}</Button>
            </div>
          }
        >
          <p className="text-xs text-mail-text-muted italic">{t('settings.migration.removalBestEffortIfConnection')}</p>
          {cancelRemoveError && (
            <p className="text-xs text-mail-danger">{cancelRemoveError}</p>
          )}
        </Dialog>
        {!showCancelConfirm && (
          <Button variant="link" size="sm" className="text-sm" onClick={onCancel}>
            {t('settings.migration.cancelMigration2')}
          </Button>
        )}
      </div>
    </div>
  );
}

function CompletionView({ migration, accounts, onRetry, onDone }) {
  const t = useT();
  const isFailed = migration.status === 'failed';
  const isCancelled = migration.status === 'cancelled';
  const notCopied = isFailed ? (migration.folders || []).filter(f => f.status !== 'completed') : [];
  const copiedSome = migration.migrated_emails > 0 || migration.skipped_emails > 0;
  const source = accounts.find(a => a.email === migration.source_email);
  const dest = accounts.find(a => a.email === migration.dest_email);

  return (
    <div className="flex flex-col items-center justify-center py-12">
      {isFailed && copiedSome ? (
        <AlertTriangle size={48} className="text-mail-warning mb-4" />
      ) : isFailed ? (
        <XCircle size={48} className="text-mail-danger mb-4" />
      ) : (
        <CheckCircle2 size={48} className="text-mail-success mb-4" />
      )}
      <h4 className="text-base font-semibold text-mail-text mb-2">
        {isFailed ? t(copiedSome ? 'settings.migration.notEverythingCopied' : 'settings.migration.migrationFailed') : isCancelled ? t('settings.migration.migrationCancelled') : t('settings.migration.migrationComplete')}
      </h4>
      <p className="text-sm text-mail-text-muted mb-1">
        {t('settings.migration.emailsMigratedAcrossFolders', { emails: migration.migrated_emails, folders: (migration.folders?.length || 0) - notCopied.length, duration: formatDuration(migration.elapsed_seconds) })}
      </p>
      {migration.skipped_emails > 0 && (
        <p className="text-xs text-mail-text-muted">{t('settings.migration.duplicatesSkipped', { count: migration.skipped_emails })}</p>
      )}
      {migration.failed_emails > 0 && (
        <p className="text-xs text-mail-danger">{t('settings.migration.emailsFailed', { count: migration.failed_emails })}</p>
      )}
      {notCopied.length > 0 && (
        <div className="mt-4 max-h-48 overflow-y-auto">
          <p className="text-sm text-mail-text mb-1">{t('settings.migration.foldersNotCopied')}</p>
          <ul className="text-sm text-mail-text-muted">
            {notCopied.map(f => <li key={f.source_path}>{decodeImapUtf7(f.source_path)}</li>)}
          </ul>
        </div>
      )}
      <div className="flex items-center gap-3 mt-6">
        {notCopied.length > 0 && source && dest && (
          <Button variant="secondary" onClick={() => onRetry(source, dest)}>{t('common.retry')}</Button>
        )}
        <button
          onClick={onDone}
          className="bg-mail-accent-fill text-white rounded-lg px-4 py-2 text-sm font-semibold"
        >
          {t('common.done')}
        </button>
      </div>
    </div>
  );
}
