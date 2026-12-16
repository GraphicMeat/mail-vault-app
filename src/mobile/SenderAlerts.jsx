// Desktop's sender safety alerts in the phone viewer (featureParity `safetyAlerts`): the dialogs
// desktop opens from its SenderAlertIcon and ReplyToAlertIcon, shown inline above the mail because
// the phone has no hover row to hang an icon on. The verdicts are the engine's (`senderAlert`,
// `replyToMismatch` on the body reply, alerts.rs); link safety off hides them, as on desktop.
// Each alert folds: its title line only, with a chevron, until a tap unfolds the explanation and
// the addresses (the viewer's top does not scroll, so an open one took the screen the message
// needs on a phone).
import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useT } from './i18n.js';
import { useMobileStore } from './store.js';
import { useMask } from './privacy.jsx';
import { SenderAlertIcon, ReplyIcon } from './icons.jsx';

/** One alert: a title button that folds and unfolds its details. */
function Alert({ level, icon, title, attr, children }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className={`mv-alert mv-alert--${level}`} role="alert" {...attr}>
      <button type="button" className="mv-alert__title" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {icon}
        <span className="mv-alert__label">{title}</span>
        <Chevron size={16} className="mv-alert__chevron" aria-hidden="true" />
      </button>
      {open && <div className="mv-alert__body">{children}</div>}
    </div>
  );
}

export default function SenderAlerts({ body, row }) {
  const t = useT();
  const mask = useMask();
  const on = useMobileStore((s) => s.prefs.linkSafetyEnabled !== false);
  if (!on || !body) return null;
  const level = body.senderAlert === 'red' || body.senderAlert === 'yellow' ? body.senderAlert : null;
  const mismatch = body.replyToMismatch && typeof body.replyToMismatch === 'object' ? body.replyToMismatch : null;
  if (!level && !mismatch) return null;
  return (
    <>
      {level && (
        <Alert level={level} icon={<SenderAlertIcon size={16} />} attr={{ 'data-mv-sender-alert': level }}
          title={level === 'red' ? t('alert.sender.senderImpersonationDetected') : t('alert.sender.suspiciousSenderName')}>
          <p>{level === 'red' ? t('alert.sender.senderSDisplayNameShows') : t('alert.sender.senderSDisplayNameLooks')}</p>
          <dl>
            <dt>{t('alert.sender.displayNameShows')}</dt>
            <dd dir="auto">{mask(row?.fromName || '', 'name')}</dd>
            <dt>{t('alert.sender.actualSenderAddress')}</dt>
            <dd>{mask(row?.fromAddress || '', 'email')}</dd>
          </dl>
        </Alert>
      )}
      {mismatch && (
        <Alert level="yellow" icon={<ReplyIcon size={16} />} attr={{ 'data-mv-reply-to-alert': '' }} title={t('alert.replyTo.domainMismatch')}>
          <p>{t('alert.replyTo.repliesMessageWouldGoDifferent')}</p>
          <dl>
            <dt>{t('alert.replyTo.sentDomain')}</dt>
            <dd>{String(mismatch.fromDomain || '')}</dd>
            <dt>{t('alert.replyTo.repliesWouldGo')}</dt>
            <dd>{String(mismatch.replyToAddress || mismatch.replyToDomain || '')}</dd>
          </dl>
        </Alert>
      )}
    </>
  );
}
