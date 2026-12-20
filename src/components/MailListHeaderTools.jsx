import React from 'react';
import { ReviewMailList } from './ui/primitives.js';
import { Search } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { MailSourceFilter } from './sidebar/FolderSelector';

/**
 * The right side of the message list's header (EmailList): where the list's mail comes from (All
 * mail, the server, or the vault; `onOpenMail` closes a view or a search first, as App's does),
 * then Search. Search opens the mailbox search from the explorer (`onSearchMailbox`), the open search's field
 * (`searchActive`), or shows and hides the search panel (`showSearch`, `onToggleSearch`).
 */
export function MailListHeaderTools({ onOpenMail, explorer, searchActive, showSearch, onToggleSearch, onSearchMailbox }) {
  const t = useT();
  const focusField = (event, testId) => event.currentTarget.closest('.mail-list')?.querySelector(`[data-testid="${testId}"]`)?.focus();
  return (
    <>
      {!ReviewMailList && <MailSourceFilter onOpenMail={onOpenMail} />}
      <button type="button" data-testid="mail-search-toggle" onClick={event => {
        if (explorer) onSearchMailbox ? onSearchMailbox() : focusField(event, 'explorer-search');
        else if (searchActive) focusField(event, 'mail-search-input');
        else onToggleSearch();
      }}
        aria-expanded={explorer ? undefined : showSearch || searchActive} aria-controls={explorer ? undefined : 'mail-search-panel'}
        className={`mail-toolbar-button shrink-0 ${showSearch || searchActive ? 'is-active' : ''}`}
        title={t('list.searchEmails')}>
        <Search size={16} /><span>{t('workspace.search')}</span>
      </button>
    </>
  );
}
