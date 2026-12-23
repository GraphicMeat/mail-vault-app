import React from 'react';
import { Text } from 'react-aria-components';
import { ChevronRight, Paperclip, Star } from 'lucide-react';
import './mail-cell.css';

// Keep desktop actions and mobile swipe/hold handlers outside the cell layout.
export function MailCell({
  unread,
  unreadLabel,
  account,
  sender,
  alert,
  count,
  picked,
  attachment,
  date,
  disclosure,
  subject,
  starred,
  actions,
  lines,
  preview,
}) {
  return (
    <>
      <Text className="ios-copy">
        <Text className="ios-line">
          <Text
            className="ios-dot"
            data-unread={unread || undefined}
            aria-label={unread ? unreadLabel : undefined}
          />
          {account}
          <Text className="ios-sender" dir="auto" data-testid="row-sender">
            {sender}
          </Text>
          {alert}
          {count > 1 && <Text className="ios-count">{picked == null ? count : picked + '/' + count}</Text>}
          {attachment && (
            <Paperclip size={13} aria-label={typeof attachment === 'string' ? attachment : undefined} />
          )}
          <Text className="ios-date">{date}</Text>
          {disclosure ?? <ChevronRight size={15} aria-hidden />}
        </Text>
        <Text className="ios-line">
          <Text className="ios-subject" dir="auto" data-testid="row-subject">
            {subject}
          </Text>
          {starred && (
            <Star
              size={13}
              fill="currentColor"
              className="ios-star"
              aria-label={typeof starred === 'string' ? starred : undefined}
            />
          )}
          {actions}
        </Text>
        {lines > 0 && preview && (
          <Text className="ios-preview" dir="auto" data-testid="row-snippet">
            {preview}
          </Text>
        )}
      </Text>
    </>
  );
}

export { MailCell as ReviewCell };
