import React from 'react';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { useT } from '../../i18n/index.js';
import { deskText } from './translate.js';
import { subjectText } from '../../i18n/subjectText';

// Keep the disclosure separate so a sender or a topic can still be opened
// and its individual messages inspected during selection.
export function SenderSelection({ item, editing, eligible, selected, keyOf, change, children }) {
  const pa = usePrivateAttr();
  const t = useT();
  if (!editing || item.type === 'email-body') return children;
  const group = item.email
    ? [item.email]
    : item.topic
      ? item.topic.emails
      : item.sender.topics.flatMap((topic) => topic.emails);
  const messages = group.filter((message) => eligible.has(keyOf(message)));
  const checked = messages.filter((message) => selected.has(keyOf(message))).length;
  const title = item.email
    ? pa(subjectText(item.email.subject))
    : item.topic
      ? pa(subjectText(item.topic.originalSubject))
      : pa(item.sender.senderName || item.sender.senderEmail, 'name');
  return (
    <div className="desk-sender-selection">
      <label>
        <input
          type="checkbox"
          checked={checked > 0 && checked === messages.length}
          disabled={!messages.length}
          ref={(node) => {
            if (node) node.indeterminate = checked > 0 && checked < messages.length;
          }}
          aria-label={[
            t('mobile.quickActions.select'),
            title,
            deskText('{count} of {total} selected', { count: checked, total: messages.length }),
          ].join(' · ')}
          onChange={(event) => change(messages, event.target.checked, event.nativeEvent.shiftKey)}
        />
      </label>
      {children}
    </div>
  );
}
