import React from 'react';
import { useComposeStore } from '../stores/composeStore';
import { motion, AnimatePresence } from 'framer-motion';
import { Loader, Check, AlertTriangle, RefreshCw, X, Send } from 'lucide-react';
import { useT, tErr } from '../i18n/index.js';
import { Private } from './privacy/Private';
import { usePrivateAttr } from '../hooks/usePrivacy';
import { findSentMailboxPath } from '../utils/sentFolder';
import { recipientsText } from '../utils/recipientLine';
import { DockSlot } from './ui/ToastDock';

/** Open the Sent folder of the account a send went out from. */
export async function openSentFolder(accountId) {
  const { useMailStore } = await import('../stores/mailStore');
  const state = useMailStore.getState();
  const account = (state.accounts || []).find(a => a.id === accountId);
  if (!account) return;
  let boxes = state.activeAccountId === accountId ? state.mailboxes : null;
  if (!boxes?.length) {
    const { getCachedMailboxes } = await import('../services/db');
    boxes = await getCachedMailboxes(accountId).catch(() => []);
  }
  await state.activateAccount(accountId, findSentMailboxPath(boxes, account.sentFolderOverride) || 'Sent');
}

// Renders one bubble per in-flight or errored send. Mirrors the minimized
// compose bubble style so the compose → send → success/error flow all lives
// on the same visual surface. Successes auto-dismiss; errors stay until the
// user retries or dismisses (which restores the compose window).
export function OutboxTray({ onRestoreDraft }) {
  const t = useT();
  const pa = usePrivateAttr();
  const items = useComposeStore(s => s.outboxItems);
  const retryOutbox = useComposeStore(s => s.retryOutbox);
  const dismissOutbox = useComposeStore(s => s.dismissOutbox);
  const cancelOutbox = useComposeStore(s => s.cancelOutbox);
  const editOutbox = useComposeStore(s => s.editOutbox);

  if (!items || items.length === 0) return null;

  return (
    <DockSlot position="bottom-right">
    <div className="pointer-events-auto flex flex-col gap-2">
      <AnimatePresence>
        {items.map(item => {
          const subject = item.composeState?.initialData?.subject || t('compose.newMessage');
          const recipient = recipientsText(item.composeState?.initialData?.to);
          // `uncertain`: the daemon said `mayHaveSent` (the connection broke
          // after the server may have taken it). Never resent on its own: the
          // user checks Sent, then retries or discards.
          const isUncertain = item.status === 'uncertain';
          const isError = item.status === 'error' || isUncertain;
          const isSent = item.status === 'sent';
          const isSending = item.status === 'sending';
          // A JMAP code reads in the app's words (tErr); anything else as before.
          const errorText = item.error ? tErr(item.error) : item.error;
          // What only the server's own words say goes behind Details.
          const raw = isError && !isUncertain && errorText && errorText === (item.error?.message ?? String(item.error)) ? errorText : null;

          return (
            <motion.div
              key={item.id}
              initial={{ y: 30, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 30, opacity: 0 }}
              transition={{ type: 'spring', damping: 25, stiffness: 300 }}
              className={`flex items-start gap-3 px-4 py-3 rounded-xl min-w-[320px] max-w-[420px] border
                         ${isError
                           ? 'bg-mail-danger-tint border-mail-danger/40'
                           : 'bg-mail-surface border-mail-strong'}`}
              data-testid={`outbox-bubble-${item.status}`}
            >
              <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0
                              ${isError ? 'bg-mail-danger-tint'
                               : isSent ? 'bg-mail-success-tint'
                               : 'bg-mail-accent/20'}`}>
                {isSending && <Loader size={14} className="text-mail-accent-text animate-spin" />}
                {isSent && <Check size={14} className="text-mail-success" />}
                {isError && <AlertTriangle size={14} className="text-mail-danger" />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-xs font-medium text-mail-text truncate"><Private kind="text">{subject}</Private></p>
                {recipient && (
                  <p className="text-[10px] text-mail-text-muted truncate">{t('outbox.toRecipient', { recipient: pa(recipient, 'name') })}</p>
                )}
                <p className={`text-[11px] mt-0.5 ${isError ? 'text-mail-danger' : 'text-mail-text-muted'}`}>
                  {isSending && t('scheduled.row.sending')}
                  {isSent && t('list.sent')}
                  {isUncertain && <span className="block font-medium">{t('outbox.mayNotHaveSent')}</span>}
                  {isUncertain && t('outbox.mayNotHaveSentDetail')}
                  {isError && !isUncertain && (raw || !errorText ? t('outbox.couldNotSend') : errorText)}
                </p>
                {raw && (
                  <details className="text-[11px] mt-0.5 text-mail-text-muted">
                    <summary className="cursor-pointer">{t('settings.accounts.technicalDetails')}</summary>
                    <p className="break-words max-h-32 overflow-y-auto select-text">{raw}</p>
                  </details>
                )}
              </div>
              {isSending && item.waiting && (
                <button
                  onClick={() => {
                    if (cancelOutbox(item.id) && onRestoreDraft && item.composeState) onRestoreDraft(item.composeState);
                  }}
                  className="flex-shrink-0 p-1 rounded-md text-mail-text-muted
                             hover:bg-mail-surface-hover hover:text-mail-text transition-colors"
                  title={t('outbox.cancelSendRestoreDraft')}
                  aria-label={t('outbox.cancelSend')}
                >
                  <X size={14} />
                </button>
              )}
              {isError && (
                <div className="flex flex-col gap-1 flex-shrink-0">
                  {isUncertain && (
                    <button
                      onClick={() => openSentFolder(item.composeState?.initialData?._accountId)
                        .catch(e => console.warn('[OutboxTray] Could not open Sent:', e))}
                      className="flex items-center gap-1 px-2 py-1 text-xs font-medium
                                 text-mail-accent-text hover:bg-mail-surface-hover rounded-md transition-colors"
                      title={t('outbox.checkSentTitle')}
                    >
                      <Send size={12} />
                      {t('outbox.checkSent')}
                    </button>
                  )}
                  <button
                    onClick={() => retryOutbox(item.id)}
                    className="flex items-center gap-1 px-2 py-1 text-xs font-medium
                               text-mail-accent-text hover:bg-mail-surface-hover rounded-md transition-colors"
                    title={isUncertain ? t('outbox.retryUncertainTitle') : t('outbox.retrySend')}
                  >
                    <RefreshCw size={12} />
                    {t('common.retry')}
                  </button>
                  {isUncertain ? (
                    <button
                      onClick={() => dismissOutbox(item.id)}
                      className="flex items-center gap-1 px-2 py-1 text-xs font-medium
                                 text-mail-text-muted hover:bg-mail-surface-hover rounded-md transition-colors"
                      title={t('outbox.discardUncertainTitle')}
                    >
                      <X size={12} />
                      {t('common.discard')}
                    </button>
                  ) : (
                  <button
                    onClick={async () => {
                      // The phone's outbox opens its own message, whole.
                      if (item.edit) { void item.edit(); return; }
                      const composeState = await editOutbox(item.id);
                      if (composeState) onRestoreDraft?.(composeState);
                    }}
                    className="flex items-center gap-1 px-2 py-1 text-xs font-medium
                               text-mail-text-muted hover:bg-mail-surface-hover rounded-md transition-colors"
                    title={t('outbox.dismissRestoreDraft')}
                  >
                    <X size={12} />
                    {t('outbox.edit')}
                  </button>
                  )}
                </div>
              )}
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
    </DockSlot>
  );
}
