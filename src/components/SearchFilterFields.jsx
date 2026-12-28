import React, { useState } from 'react';
import { useT } from '../i18n/index.js';
import { usePrivateAttr, usePrivateInputClass } from '../hooks/usePrivacy';
import { registerPopoverLayer } from '../hooks/useDialogA11y';
import { useSearchSuggestions } from '../hooks/useSearchSuggestions';
import { SearchFilterFieldsView } from './SearchFilterFieldsView.jsx';
import { SettingsViewProvider } from './settings/views/viewContext';

/**
 * The Search Filters panel's fields on desktop (SearchBar's funnel, a lesson's sample): the shared
 * fields (SearchFilterFieldsView.jsx) over desktop's catalog and privacy masking, with the index's
 * senders for the text typed in From (`suggestAccounts`, `suggestMailboxes`: none is every one).
 */
export function SearchFilterFields({ suggestAccounts, suggestMailboxes, ...props }) {
  const t = useT();
  const privateInput = usePrivateInputClass();
  const pa = usePrivateAttr();
  const [typedSender, setTypedSender] = useState('');
  const senders = useSearchSuggestions(typedSender, suggestAccounts, suggestMailboxes)
    .filter(found => found.kind === 'sender')
    .map(({ label, detail, count }) => ({
      value: detail || label, label: pa(label, detail ? 'name' : 'email'), detail: pa(detail, 'email'), count,
    }));
  return (
    <SettingsViewProvider t={t} privateInputClass={privateInput} registerPopoverLayer={registerPopoverLayer}>
      <SearchFilterFieldsView {...props} senders={senders} senderLabel={name => pa(name, 'email')}
        typedSender={typedSender} onTypeSender={setTypedSender} />
    </SettingsViewProvider>
  );
}
