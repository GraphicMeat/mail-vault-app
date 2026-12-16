import React from 'react';
import { useT } from '../i18n/index.js';
import { usePrivateInputClass } from '../hooks/usePrivacy';
import { SearchFilterFieldsView } from './SearchFilterFieldsView.jsx';
import { SettingsViewProvider } from './settings/views/viewContext';

/**
 * The Search Filters panel's fields on desktop (SearchBar's funnel, a lesson's sample): the shared
 * fields (SearchFilterFieldsView.jsx) over desktop's catalog and privacy masking.
 */
export function SearchFilterFields(props) {
  const t = useT();
  const privateInput = usePrivateInputClass();
  return (
    <SettingsViewProvider t={t} privateInputClass={privateInput}>
      <SearchFilterFieldsView {...props} />
    </SettingsViewProvider>
  );
}
