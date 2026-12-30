import { ChatList, ChatItem } from './ui/primitives.js';
import { Button } from './ui/Button';
import React, { memo, useMemo } from 'react';
import {
  getAvatarColor,
  getInitials,
  correspondentName,
  isMissingSender,
  formatRelativeTime
} from '../utils/emailParser';
import { ChevronLeft, MessageCircle, Calendar } from 'lucide-react';
import { getLinkAlertLevel, getAlertsForEmails } from '../services/bodyScan';
import { useMailStore } from '../stores/mailStore';
import { formatDateOnly } from '../utils/dateFormat';
import { LinkAlertIcon } from './LinkAlertIcon';
import { SenderAlertIcon, getSenderAlertLevel } from './SenderAlertIcon';
import { t as tr, useT  } from '../i18n/index.js';
import { Private } from './privacy/Private';
import { subjectText } from '../i18n/subjectText';

export function ChatTopicsList({ correspondent, topics, onBack, onSelectTopic }) {
  const t = useT();
  const avatarColor = getAvatarColor(correspondent.email);
  const initials = getInitials(correspondent.name, correspondent.email);

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="border-b border-mail-border bg-mail-surface">
      <div data-tauri-drag-region className="chat-content-column flex items-center gap-2.5 px-6 py-3">
        <Button variant="ghost" size="sm" className="shrink-0"
          data-nav-back="" title={t('workspace.backConversations')} aria-label={t('workspace.backConversations')} onClick={onBack}
        >
          <ChevronLeft size={18} className="text-mail-text-muted" /><span className="hidden sm:inline">{t('workspace.conversations')}</span>
        </Button>

        <div
          className="w-7 h-7 rounded-full flex items-center justify-center text-white text-xs font-semibold flex-shrink-0"
          style={{ backgroundColor: avatarColor }}
        >
          {initials}
        </div>

        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-semibold text-mail-text truncate leading-tight">
            <Private kind="name">{correspondentName(correspondent)}</Private>
          </h2>
          {!isMissingSender({ name: correspondent.name, address: correspondent.email }) && (
            <p className="text-[11px] text-mail-text-muted truncate leading-tight">
              <Private kind="email">{correspondent.email}</Private>
            </p>
          )}
        </div>

        <div className="text-right whitespace-nowrap text-[11px] text-mail-text-muted">
          <p>{t('common.messageCount', { count: correspondent.emails.length })}</p>
          <p>{t('chat.topicsCount', { count: topics.length })}</p>
        </div>
      </div>

      </div>

      {/* Topics List */}
      <div className="flex-1 overflow-y-auto">
        <div className="chat-content-column">
        <ChatList aria-label={t('chat.topicsCount', { count: topics.length })}>
        {topics.map(topic => (
          <TopicRow
            key={topic.threadId}
            topic={topic}
            onClick={() => onSelectTopic(topic)}
          />
        ))}</ChatList>
        </div>
      </div>
    </div>
  );
}

const TopicRow = memo(function TopicRow({ topic, onClick }) {
  const t = useT();
  const unreadCount = topic.emails.filter(e => !e.flags?.includes('\\Seen')).length;
  const hasAttachments = topic.emails.some(e => e.hasAttachments);

  const dateRangeText = useMemo(() => {
    if (!topic.dateRange.start || !topic.dateRange.end) return '';

    const start = topic.dateRange.start;
    const end = topic.dateRange.end;

    // Same day
    if (start.toDateString() === end.toDateString()) {
      return formatDateOnly(end);
    }

    // Different days
    return `${formatDateOnly(start)} - ${formatDateOnly(end)}`;
  }, [topic.dateRange]);

  return (
    <ChatItem
      onAction={onClick} textValue={dateRangeText || t('common.noSubject')} id={topic.threadId}
      className="flex items-start gap-3 px-6 py-4 border-b border-mail-border
                cursor-pointer hover:bg-mail-surface-hover transition-colors"
    >
      {/* Topic Icon */}
      <div className="w-10 h-10 rounded-lg bg-mail-accent/10 flex items-center justify-center flex-shrink-0">
        <MessageCircle size={20} className="text-mail-accent-text" />
      </div>

      {/* Content */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <h3 className={`text-sm truncate min-w-0 flex items-center gap-1 ${unreadCount > 0 ? 'font-semibold text-mail-text' : 'text-mail-text'}`}>
            {(() => { const sa = getSenderAlertLevel(topic.emails); return sa ? <SenderAlertIcon level={sa.level} email={sa.email} size={14} /> : null; })()}
            <LinkAlertIcon level={getLinkAlertLevel(topic.emails)} size={14} alerts={getAlertsForEmails(topic.emails, useMailStore.getState())} />
            <span className="truncate"><Private kind="text">{subjectText(topic.subject)}</Private></span>
          </h3>

          {unreadCount > 0 && (
            <span className="flex-shrink-0 min-w-[20px] h-5 px-1.5 bg-mail-accent-fill rounded-full
                          text-white text-xs font-medium flex items-center justify-center">
              {unreadCount}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3 mt-1 text-xs text-mail-text-muted">
          <span className="flex items-center gap-1">
            <MessageCircle size={12} />
            {t('common.messageCount', { count: topic.emails.length })}
          </span>

          {dateRangeText && (
            <span className="flex items-center gap-1">
              <Calendar size={12} />
              {dateRangeText}
            </span>
          )}

          {hasAttachments && (
            <span className="text-mail-accent-text">{t('chat.topics.hasAttachments')}</span>
          )}
        </div>
      </div>

      {/* Arrow */}
      <ChevronLeft size={16} className="text-mail-text-muted rotate-180 flex-shrink-0 mt-1" />
    </ChatItem>
  );
});
