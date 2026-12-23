import React from 'react';
import { useT } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { formatEmailDate } from '../../utils/dateFormat';
import { HEADER_CLASS, MONTH_HEADER_H } from './DateScrubber';

/** The band above the first row of a recipient's mail (utils/recipientGroups.js), in the month band's place. */
export function RecipientHeader({ group }) {
  const t = useT();
  if (!group) return null;
  // Counted on each paint: the store marks a message read on the row's own object.
  const emails = group.rows.flatMap(row => (row.type === 'thread-member' ? [] : row.thread?.emails || [row.email]));
  const unread = emails.filter(email => !email._fromSentFolder && !email.flags?.includes('\\Seen')).length;
  const newest = group.rows[0].thread?.lastDate || (group.rows[0].email?.date || group.rows[0].email?.internalDate);
  return (
    <div data-testid="list-recipient-header" data-recipient={group.address} className={`${HEADER_CLASS} justify-between gap-2`} style={{ height: MONTH_HEADER_H }}>
      <span className="truncate" dir="auto">{group.address ? <Private kind="email">{group.address}</Private> : t('list.otherRecipients')}</span>
      <span className="shrink-0 font-normal">
        {[unread > 0 && t('explorer.unreadCount', { count: unread }), newest && formatEmailDate(newest)].filter(Boolean).join(' · ')}
      </span>
    </div>
  );
}
