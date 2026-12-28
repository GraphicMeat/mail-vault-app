import React from 'react';
import { motion } from 'framer-motion';
import { X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { composeSessionData, isTerminalCompose } from '../../services/composeSession';
import { firstLetter } from '../../utils/firstLetter';
import { BubbleGrip } from '../ui/BubbleGrip';
import { recipientsText } from '../../utils/recipientLine';

/** A minimized compose window: click (or Enter) restores it, X closes it (App asks first when it holds words). */
export function ComposeBubble({ window: w, onRestore, onRetryCleanup, onClose }) {
  const t = useT();
  const data = composeSessionData(w);
  const terminal = isTerminalCompose(data);
  const cleanupStateLabel = data?._draftTerminal === 'sent' ? t('compose.sentCleanupPending')
    : data?._draftTerminal === 'scheduled' ? t('compose.scheduledCleanupPending')
    : data?._draftCleanupState === 'pending' ? t('compose.draftCleanupPending') : t('compose.draftCleanupUnknown');
  const cleanupLabel = data?._draftCleanupPersistError ? `${cleanupStateLabel} ${t('compose.draftCleanupStorageFailed')}` : cleanupStateLabel;
  const subject = data?.subject || w.replyTo?.subject || '';
  const displaySubject = w.mode === 'reply' || w.mode === 'replyAll'
    ? (subject.startsWith('Re:') ? subject : t('app.re', { subject }))
    : w.mode === 'forward'
    ? (subject.startsWith('Fwd:') ? subject : t('app.fwd', { subject }))
    : subject || t('compose.newMessage');
  const recipient = recipientsText(data?.to || w.replyTo?.from?.address);
  const open = terminal ? onRetryCleanup : onRestore;
  return (
    <motion.div
      data-testid="compose-bubble"
      initial={{ x: 100, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      exit={{ x: 100, opacity: 0 }}
      className="flex items-center gap-2 bg-mail-surface border border-mail-strong
                 rounded-lg pr-3 cursor-pointer hover:bg-mail-surface-hover
                 transition-colors max-w-[280px] group"
    >
      <BubbleGrip />
      {/* Its own handler: the build's React Aria button keeps a click from the box around it. */}
      <div role="button" tabIndex={0} onClick={open} className="flex items-center gap-2 flex-1 min-w-0 pl-3 py-2"
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}>
        <div className="w-7 h-7 rounded-full bg-mail-accent/20 flex items-center justify-center flex-shrink-0">
          <span className="text-xs font-semibold text-mail-accent-text" aria-hidden="true">{firstLetter(recipient, 'N')}</span>
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-xs font-medium text-mail-text truncate">{displaySubject}</p>
          {terminal ? <p data-testid="compose-cleanup-status" className="text-[10px] text-mail-text-muted">{cleanupLabel}</p> : recipient && <p className="text-[10px] text-mail-text-muted truncate">{recipient}</p>}
        </div>
      </div>
      <button
        type="button"
        aria-label={terminal ? undefined : t('common.close')}
        title={terminal ? undefined : t('common.close')}
        onClick={(e) => { e.stopPropagation(); (terminal ? onRetryCleanup : onClose)(); }}
        className="p-0.5 hover:bg-mail-border rounded opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
      >
        {terminal ? <span className="text-xs">{t('common.retry')}</span> : <X size={12} className="text-mail-text-muted" />}
      </button>
    </motion.div>
  );
}
