// Desktop's sender safety alerts in the phone viewer (featureParity `safetyAlerts`): the dialogs
// desktop opens from its SenderAlertIcon and ReplyToAlertIcon, shown inline above the mail because
// the phone has no hover row to hang an icon on. The verdicts are the engine's (`senderAlert`,
// `replyToMismatch` on the body reply, alerts.rs); link safety off hides them, as on desktop.
import React from 'react';
import { useT } from './i18n.js';
import { useMobileStore } from './store.js';
import { useMask } from './privacy.jsx';
import { SenderAlertIcon, ReplyIcon } from './icons.jsx';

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
        <div className={`mv-alert mv-alert--${level}`} role="alert" data-mv-sender-alert={level}>
          <p className="mv-alert__title">
            <SenderAlertIcon size={16} />
            {level === 'red' ? t('alert.sender.senderImpersonationDetected') : t('alert.sender.suspiciousSenderName')}
          </p>
          <p>{level === 'red' ? t('alert.sender.senderSDisplayNameShows') : t('alert.sender.senderSDisplayNameLooks')}</p>
          <dl>
            <dt>{t('alert.sender.displayNameShows')}</dt>
            <dd dir="auto">{mask(row?.fromName || '', 'name')}</dd>
            <dt>{t('alert.sender.actualSenderAddress')}</dt>
            <dd>{mask(row?.fromAddress || '', 'email')}</dd>
          </dl>
        </div>
      )}
      {mismatch && (
        <div className="mv-alert mv-alert--yellow" role="alert" data-mv-reply-to-alert>
          <p className="mv-alert__title">
            <ReplyIcon size={16} />
            {t('alert.replyTo.domainMismatch')}
          </p>
          <p>{t('alert.replyTo.repliesMessageWouldGoDifferent')}</p>
          <dl>
            <dt>{t('alert.replyTo.sentDomain')}</dt>
            <dd>{String(mismatch.fromDomain || '')}</dd>
            <dt>{t('alert.replyTo.repliesWouldGo')}</dt>
            <dd>{String(mismatch.replyToAddress || mismatch.replyToDomain || '')}</dd>
          </dl>
        </div>
      )}
    </>
  );
}
