import React from 'react';
import { ChevronDown, ShieldAlert, AlertTriangle } from 'lucide-react';
import { MailCell } from '../aria/MailCell';
import { useT } from '../../i18n';
import { getSenderAlertLevel } from '../../components/SenderAlertIcon';
import { getLinkAlertLevel } from '../../services/bodyScan';
import { formatEmailDate } from '../../utils/dateFormat';

// Group summaries share the message cell but open their children rather than a message.
export function GroupCell({title, detail, messages, date, expanded, icon, unread, actions}) {
  const t = useT();
  const count = unread ?? messages.filter(row => !row.flags?.includes('\\Seen')).length;
  const sender = getSenderAlertLevel(messages);
  const links = getLinkAlertLevel(messages);
  return <MailCell sender={title} subject={detail} account={icon}
    unread={count > 0} unreadLabel={t('workspace.unread')} count={messages.length}
    alert={<>
      {sender && <ShieldAlert size={14} className={sender.level === 'red' ? 'text-mail-danger':'text-mail-warning'} aria-label={t('alert.sender.suspiciousSenderName')} />}
      {links && <AlertTriangle size={14} className={links === 'red' ? 'text-mail-danger':'text-mail-warning'} aria-label={t(links === 'red' ? 'alert.link.dangerousLinksDetected':'alert.link.suspiciousLinksDetected')} />}
    </>}
    actions={actions ?? (count > 0 ? <span className="ios-unread-count">{count}</span> : null)}
    date={date && formatEmailDate(date)} disclosure={expanded ? <ChevronDown size={15} aria-hidden/> : undefined} />
}
