import React from 'react';
import { Paperclip, Star, User } from 'lucide-react';
import { useT } from '../../i18n';
import { getAvatarColor, getInitials } from '../../utils/emailParser';
import { highlightTerms } from '../../utils/iframeSearchHighlight';
import { parseSearchQuery } from '../../utils/searchQuery';
import { splitSenders } from '../../utils/queryGroups';
import './search-result-cell.css';

function pattern(words) {
  const terms = highlightTerms(words).sort((a, b) => b.length - a.length);
  if (!terms.length) return null;
  const escaped = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp('(' + escaped.join('|') + ')', 'iu');
}

// Compile once per grid, using only the terms that apply to each field.
export function resultHighlights(query, masked) {
  if (query == null) return null;
  if (masked) return { masked: true };
  const { text, sender, subject } = parseSearchQuery(query);
  return {
    sender: pattern([text, ...splitSenders(sender)].join(' ')),
    subject: pattern([text, subject].join(' ')),
  };
}

function highlight(text, match) {
  return match ? text.split(match).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part) : text;
}

export function SearchResultCell({
  highlights, sender, subject, account, unread, unreadLabel, date,
  attachment, count, picked, disclosure, starred, actions,
}) {
  const t = useT();
  return (
    <span className="search-result-cell">
      <span className="search-initials" aria-hidden="true" data-testid="search-initials"
        style={{ '--sender-color': getAvatarColor(highlights.masked ? '' : sender) }}>
        {highlights.masked ? <User size={18} /> : getInitials(sender, sender)}
      </span>
      <span className="search-sender">
        {account}
        <strong className="search-match-text" dir="auto" data-testid="row-sender">{highlight(sender, highlights.sender)}</strong>
        {count > 1 && <span className="ios-count">{picked == null ? count : picked + '/' + count}</span>}
      </span>
      <span className="ios-line search-subject">
        <span className="search-match-text" dir="auto" data-testid="row-subject">{highlight(subject, highlights.subject)}</span>
        {starred && <Star size={14} className="ios-star" fill="currentColor" aria-label={t('search.starred')} />}
        {actions}
      </span>
      <span className="search-date">
        {unread && <span className="ios-dot" data-unread="true" role="img" aria-label={unreadLabel} />}
        {attachment && <Paperclip size={15} aria-label={t('search.hasAttachments')} />}
        {date}
        {disclosure}
      </span>
    </span>
  );
}
