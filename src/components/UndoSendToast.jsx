import React, { useState, useEffect } from 'react';
import { ToastShell } from './ui/ToastShell';
import { Button } from './ui/Button';
import { useComposeStore } from '../stores/composeStore';
import { AnimatePresence } from 'framer-motion';
import { Undo2, Mail } from 'lucide-react';
import { t as tr, useT  } from '../i18n/index.js';
import { Private } from './privacy/Private';
import { haptic } from '../mobile/haptics';
import { usePrivateAttr } from '../hooks/usePrivacy';
import { recipientsText } from '../utils/recipientLine';

/** The time left as the toast counts it: "15 seconds", or "1:00" from a minute up. Also tip 9's sample. */
export function formatCountdown(seconds) {
  if (seconds >= 60) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  return tr('common.secondCount', { count: seconds });
}

export function UndoSendToast({ onUndo }) {
  const t = useT();
  const pa = usePrivateAttr();
  const pendingSend = useComposeStore(s => s.pendingSend);
  const cancelPendingSend = useComposeStore(s => s.cancelPendingSend);
  const [secondsLeft, setSecondsLeft] = useState(0);

  useEffect(() => {
    if (!pendingSend) return;
    const update = () => {
      const elapsed = (Date.now() - pendingSend.timestamp) / 1000;
      const remaining = Math.max(0, Math.ceil(pendingSend.delay - elapsed));
      setSecondsLeft(remaining);
    };
    update();
    const interval = setInterval(update, 200);
    return () => clearInterval(interval);
  }, [pendingSend]);

  const handleUndo = () => {
    haptic.notify('success');
    // This entry, not whichever is newest by the time the click lands.
    const reopen = composeState => { if (composeState) onUndo?.(composeState); };
    const composeState = cancelPendingSend(pendingSend?.id);
    // The phone's engine holds the message: it comes back in a moment, or had already gone.
    if (composeState?.then) composeState.then(reopen);
    else reopen(composeState);
  };

  const visible = !!pendingSend;
  const subject = pendingSend?.composeState?.initialData?.subject;
  const recipient = recipientsText(pendingSend?.composeState?.initialData?.to);

  return (
    <AnimatePresence>
      {visible && (
        <ToastShell
          position="bottom-center"
          brief
          data-testid="undo-send-toast"
          className="flex items-center gap-3 px-5 py-3 min-w-[320px] max-w-[480px]"
        >
            <>
                <div className="w-8 h-8 rounded-full bg-mail-accent/20 flex items-center justify-center flex-shrink-0">
                  <Mail size={14} className="text-mail-accent-text" />
                </div>
                <div className="flex-1 min-w-0">
                  {subject && (
                    <p className="text-xs font-medium text-mail-text truncate"><Private kind="text">{subject}</Private></p>
                  )}
                  <p className="text-xs text-mail-text-muted">
                    {recipient ? tr('undoSend.to', { recipient: pa(recipient, 'name') }) : ''}{tr('undoSend.sendingIn')}{' '}
                    <span className="font-semibold tabular-nums text-mail-text">{formatCountdown(secondsLeft)}</span>
                  </p>
                </div>
                <Button
                  variant="link"
                  size="sm"
                  data-testid="undo-send-btn"
                  onClick={handleUndo}
                  className="font-medium hover:bg-mail-surface-hover flex-shrink-0"
                >
                  <Undo2 size={14} />
                  {t('undoSend.undo')}
                </Button>
            </>
        </ToastShell>
      )}
    </AnimatePresence>
  );
}
