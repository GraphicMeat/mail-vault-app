// @vitest-environment jsdom
// The sidebar has no Accounts heading row (title and +); section headings keep their right inset.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
}));

const accounts = [
  { id: 'studio', name: 'Studio', email: 'studio@example.com', authType: 'password' },
  { id: 'personal', name: 'Personal', email: 'personal@example.com', authType: 'oauth2' },
];

beforeEach(() => {
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list',
    displayNames: {}, hiddenAccounts: {}, accountOrder: [], accountColors: {}, unreadPerAccount: { personal: 42 },
    expandedFolders: {}, billingProfile: null, accountGroups: {}, collapsedAccountGroups: {},
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null,
    mailboxes: [{ name: 'INBOX', path: 'INBOX' }], emails: [], localEmails: [], connectionStatus: 'connected',
    connectionError: null, connectionErrorType: null, loading: false, loadingMore: false, totalEmails: 0,
    viewMode: 'all', folderStatus: {},
  });
});
afterEach(cleanup);

describe('Accounts heading row', () => {
  // The sidebar draws no "Accounts" heading with a + beside it: Add account lives in Settings >
  // Accounts and in the switcher's chooser. With no account yet, the empty list keeps its own button.
  for (const layout of ['list', 'switcher']) {
    it(`is not drawn (${layout})`, () => {
      useSettingsStore.setState({ sidebarAccounts: layout });
      const { container } = render(<Sidebar />);
      expect(screen.queryByRole('heading', { name: t('workspace.accounts') })).toBeNull();
      expect(screen.queryByRole('button', { name: t('sidebar.addAccount') })).toBeNull();
      expect(container.querySelector('.sidebar-add-account')).toBeNull();
    });
  }

  it('the empty list still offers Add account', () => {
    useMailStore.setState({ accounts: [], activeAccountId: null });
    render(<Sidebar />);
    expect(screen.getByTestId('add-account-btn')).toBeTruthy();
  });
});

describe('section heading right inset', () => {
  // A heading's trailing button (Add account, new view, new folder) lines up with the rows' unread
  // counts: the heading is inset 8px on both sides, as every row is.
  it('the heading pads its right side like its left, as the rows do', async () => {
    const fs = await import('node:fs');
    const css = fs.readFileSync('src/styles/sidebar-navigation.css', 'utf8');
    const rule = css.split('\n').find(line => line.startsWith('.sidebar-section-heading {'));
    expect(rule).toContain('padding-inline: 8px');
    expect(rule).not.toContain('padding-left');
  });
});
