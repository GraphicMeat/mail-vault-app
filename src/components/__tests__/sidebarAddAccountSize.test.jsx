// @vitest-environment jsdom
// The Accounts heading's Add account button is the size of a two-digit unread count: it is built
// on the count's own box (`sidebar-unread-count`, sized by "00"), so one CSS rule sizes both.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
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

const addButtonIn = (heading) => within(heading).getByRole('button', { name: t('sidebar.addAccount') });

describe('Accounts heading Add account button', () => {
  for (const layout of ['list', 'switcher']) {
    it(`is a two-digit unread count's box (${layout})`, () => {
      useSettingsStore.setState({ sidebarAccounts: layout });
      render(<Sidebar />);
      const heading = screen.getByRole('heading', { name: t('workspace.accounts') }).parentElement;
      const add = addButtonIn(heading);
      expect(add.classList.contains('sidebar-unread-count')).toBe(true);
      expect(add.classList.contains('sidebar-add-account')).toBe(true);
      const sizer = add.querySelector('.sidebar-add-account-sizer');
      expect(sizer?.textContent).toBe('00');
      expect(sizer?.getAttribute('aria-hidden')).toBe('true');
      expect(add.querySelector('svg')).not.toBeNull();
    });
  }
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
