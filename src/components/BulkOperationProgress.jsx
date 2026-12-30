import { Button } from './ui/Button';
import React, { useState, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  HardDrive, Trash2, Check, AlertCircle, Minimize2, Maximize2, X, Shield
} from 'lucide-react';
import { t as tr, t, tErr, useT   } from '../i18n/index.js';
import { DockSlot } from './ui/ToastDock';
import { formatCount } from '../utils/formatCount';
import { isDeleteBulkType } from '../services/BulkOperationManager';

export const PHASE_LABELS = () => ({
  archive: tr('bulk.progress.downloading'),
  verify: tr('bulk.progress.verifying'),
  copy: tr('bulk.progress.backingUp'),
  delete: tr('bulk.progress.deleting'),
  vault: tr('bulk.progress.removingVault'),
  backup: tr('bulk.progress.clearingBackup'),
});

const PHASE_ICONS = {
  archive: HardDrive,
  verify: Check,
  copy: Shield,
  delete: Trash2,
  vault: HardDrive,
  backup: Shield,
};

export function BulkOperationProgress({ operation, onCancel, onDismiss }) {
  const t = useT();
  const [minimized, setMinimized] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);

  const handleDismiss = useCallback(() => {
    if (onDismiss) onDismiss();
  }, [onDismiss]);

  const status = operation?.status;
  const currentPhase = operation?.currentPhase;
  const total = operation?.total ?? 0;
  const completed = operation?.completed ?? 0;
  const type = operation?.type;
  // A delete's failures are retried after the run and stay queued: the chip
  // never counts them. What is still failing after that is reported by the
  // delete itself.
  const isDelete = isDeleteBulkType(type);
  const errors = isDelete ? 0 : operation?.errors ?? 0;
  const percentage = total > 0 ? Math.round((completed / total) * 100) : 0;
  const isComplete = status === 'complete';
  const isCancelled = status === 'cancelled';
  const isError = status === 'error';
  const isActive = ['starting', 'archiving', 'verifying', 'backingUp', 'deleting', 'cancelling'].includes(status);
  const isDone = isComplete || isCancelled || isError;

  // Auto-dismiss after 4s on success
  useEffect(() => {
    if (isDelete ? isComplete || isError : isComplete && errors === 0) {
      const timer = setTimeout(handleDismiss, 4000);
      return () => clearTimeout(timer);
    }
  }, [isComplete, isError, isDelete, errors, handleDismiss]);

  if (!operation) return null;

  // Determine phase count for display
  // Archive, Back up & Delete shows every step: download, verify, back up, delete.
  const backsUp = type === 'archive_backup_delete';
  const totalPhases = backsUp ? 4 : type === 'archive_and_delete' ? 2 : 1;
  // Custody colours only when the operation really does move mail into the vault.
  // A delete (or delete_everywhere) is not "server becoming vault".
  const movesToVault = type === 'archive' || type === 'archive_and_delete' || backsUp;
  const currentPhaseNum = backsUp
    ? ({ archive: 1, verify: 2, copy: 3, delete: 4 }[currentPhase] || 1)
    : currentPhase === 'delete' && type === 'archive_and_delete' ? 2 : 1;

  // Everything counted, the run not closed yet: nothing is left to cancel.
  const allCounted = isActive && total > 0 && completed >= total;
  const lastPhase = type === 'delete_everywhere' ? ['vault', 'backup'].includes(currentPhase) : currentPhaseNum === totalPhases;
  const finishing = allCounted && lastPhase;

  const PhaseIcon = PHASE_ICONS[currentPhase] || HardDrive;
  const phaseLabel = finishing ? t('bulk.progress.finishing') : PHASE_LABELS()[currentPhase] || t('common.processing');

  // Thousands of messages leave the server here, and until now the whole
  // operation was silent to a screen reader — the bar is the only report it
  // makes. Announce phase changes, quarter milestones and the outcome; not
  // every percent, which would talk over the user for the whole run.
  const milestone = Math.floor(percentage / 25) * 25;
  const of = t('bulk.progress.completedOfTotal', { completed: formatCount(completed), total: formatCount(total) });
  const announcement = isComplete
    ? (errors > 0 ? t('bulk.progress.finishedFailedMessages', { errors: formatCount(errors), of }) : t('bulk.progress.finishedMessages', { of }))
    : isCancelled ? t('bulk.progress.cancelledMessages', { of })
    : isError ? t('bulk.progress.stoppedErrorMessages', { of })
    : t('bulk.progress.messages', { phaseLabel, milestone, total: formatCount(total) });
  const liveRegion = <p role="status" aria-live="polite" className="sr-only">{announcement}</p>;

  if (!isActive && !isComplete && !isCancelled && !isError) return null;

  // Minimized view
  if (minimized && isActive) {
    return (
      <DockSlot position="bottom-right">
      <motion.div
        initial={{ y: 100, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        className="pointer-events-auto"
      >
        {liveRegion}
        <button
          onClick={() => setMinimized(false)}
          className="flex items-center gap-2 px-3 py-2 bg-mail-surface border border-mail-strong
                    rounded-lg hover:bg-mail-surface-hover transition-colors"
        >
          <PhaseIcon size={14} className="text-mail-accent-text animate-pulse" />
          <span className="text-sm text-mail-text">{phaseLabel}... {percentage}%</span>
          <Maximize2 size={12} className="text-mail-text-muted" />
        </button>
      </motion.div>
      </DockSlot>
    );
  }

  return (
    <AnimatePresence>
      <DockSlot position="bottom-right" key="bulk-op-progress">
      <motion.div
        initial={{ y: 100, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: 100, opacity: 0 }}
        className="pointer-events-auto"
      >
        {liveRegion}
        <div className={`bg-mail-surface border rounded-xl overflow-hidden min-w-[320px]
                        transition-[border-color] duration-[var(--mv-transition)]
                        ${isError ? 'border-mail-danger' : isComplete && movesToVault ? 'border-mail-local' : 'border-mail-strong'}`}>
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-mail-border">
            <div className="flex items-center gap-2">
              {isComplete ? (
                /* The last frame of a bulk run is the product's promise being
                   kept — these messages are on your disk and the server can be
                   emptied now. One beat, and in Vault Emerald when the run is
                   the one that moved mail into the vault. */
                <div className={`op-landed w-6 h-6 rounded-full flex items-center justify-center
                                ${movesToVault ? 'bg-mail-local-tint' : 'bg-mail-success-tint'}`}>
                  <Check size={14} className={movesToVault ? 'text-mail-local' : 'text-mail-success'} />
                </div>
              ) : isError ? (
                <div className="op-landed w-6 h-6 bg-mail-danger-tint rounded-full flex items-center justify-center">
                  <AlertCircle size={14} className="text-mail-danger" />
                </div>
              ) : (
                <div className="w-6 h-6 bg-mail-accent/20 rounded-full flex items-center justify-center">
                  <PhaseIcon size={14} className="text-mail-accent-text" />
                </div>
              )}
              <span className="font-medium text-mail-text text-sm">
                {isComplete
                  ? t('bulk.progress.operationComplete')
                  : isCancelled
                    ? t('bulk.progress.operationCancelled')
                    : isError
                      ? t('bulk.progress.operationFailed')
                      : totalPhases > 1 && !finishing
                        ? t('bulk.progress.phase', { currentPhaseNum, totalPhases, phaseLabel })
                        : phaseLabel}
              </span>
            </div>

            <div className="flex items-center gap-1">
              {isDone ? (
                <Button variant="ghost" icon size="xs" className="hover:bg-mail-border"
                  onClick={handleDismiss}
                >
                  <X size={14} className="text-mail-text-muted" />
                </Button>
              ) : isActive ? (
                <>
                  <Button variant="ghost" icon size="xs" className="hover:bg-mail-border"
                    onClick={() => setMinimized(true)}
                    title={t('common.minimize')}
                  >
                    <Minimize2 size={14} className="text-mail-text-muted" />
                  </Button>
                  {!finishing && <Button variant="ghost" size="xs" className="hover:bg-mail-border hover:text-mail-danger"
                    disabled={status === 'starting' || status === 'cancelling'}
                    onClick={() => setShowCancelConfirm(true)}
                  >
                    {t('common.cancel')}
                  </Button>}
                </>
              ) : null}
            </div>
          </div>

          {/* Cancel confirmation */}
          {showCancelConfirm && isActive && !finishing && (
            <div className="px-4 py-3 bg-mail-danger/5 border-b border-mail-border">
              <p className="text-xs text-mail-text mb-2">{t('bulk.progress.cancelOperationAlreadyArchivedEmails')}</p>
              <div className="flex gap-2">
                <button
                  onClick={() => setShowCancelConfirm(false)}
                  className="px-3 py-1 text-xs bg-mail-surface border border-mail-border rounded-lg
                            hover:bg-mail-surface-hover transition-colors text-mail-text"
                >
                  {t('common.continue')}
                </button>
                <button
                  onClick={() => { setShowCancelConfirm(false); onCancel(); }}
                  className="px-3 py-1 text-xs bg-mail-danger text-white rounded-lg
                            hover:bg-mail-danger/90 transition-colors"
                >
                  {t('bulk.progress.yesStop')}
                </button>
              </div>
            </div>
          )}

          {/* Progress */}
          <div className="px-4 py-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm text-mail-text-muted">
                {t('bulk.progress.completedOfTotalEmails', { completed: formatCount(completed), total: formatCount(total) })}
              </span>
              <span className="text-sm font-medium text-mail-accent-text">
                {percentage}%
              </span>
            </div>

            {/* When the operation moves mail into the vault, the track IS the
                custody story: the filled part is Vault Emerald (this many are
                on your disk now) over a Server Blue field (this many are still
                only on the server). Every other operation gets a plain accent
                bar. A failed run drops out of the story into danger. */}
            <div className={`h-2 rounded-full overflow-hidden ${movesToVault ? 'bg-mail-server-tint' : 'bg-mail-surface-hover'}`}>
              <motion.div
                initial={{ width: 0 }}
                animate={{ width: `${percentage}%` }}
                transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
                className={`h-full rounded-full ${isError ? 'bg-mail-danger' : movesToVault ? 'bg-mail-local' : 'bg-mail-accent'}`}
              />
            </div>

            {(errors > 0 || (!isDelete && isError && operation?.lastError)) && (
              <div className="mt-2 text-xs text-mail-danger">
                {operation?.lastError ? tErr(operation.lastError) : t('settings.migration.emailsFailedCount', { count: errors })}
              </div>
            )}
          </div>
        </div>
      </motion.div>
      </DockSlot>
    </AnimatePresence>
  );
}
