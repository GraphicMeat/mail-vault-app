// Settings > Accounts > Order: the accounts in the order the sidebar and the pickers list them,
// dragged by a row's handle or moved with its arrow keys (views/ReorderListView.jsx).
import React from 'react';
import { useSettingsStore, getAccountColor, getAccountInitial } from '../../stores/settingsStore';
import { Private } from '../privacy/Private';
import { AccountReorderList } from './AccountReorderList';

export function AccountOrderSettings({ accounts }) {
  const { getOrderedAccounts, setAccountOrder, displayNames, accountColors } = useSettingsStore();
  const ordered = getOrderedAccounts(accounts);
  return (
    <div className="account-order-settings">
      <AccountReorderList accounts={ordered} onReorder={setAccountOrder} privateKind="email">
        {account => (
          <div className="account-settings-account-button">
            <div className="w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-white text-sm font-bold select-none"
              style={{ backgroundColor: getAccountColor(accountColors, account) }} aria-hidden="true">
              {getAccountInitial(account, displayNames?.[account.id])}
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-mail-text truncate"><Private kind="name">{displayNames?.[account.id] || account.name || account.email?.split('@')[0]}</Private></div>
              <div className="text-xs text-mail-text-muted truncate"><Private kind="email">{account.email}</Private></div>
            </div>
          </div>
        )}
      </AccountReorderList>
    </div>
  );
}
