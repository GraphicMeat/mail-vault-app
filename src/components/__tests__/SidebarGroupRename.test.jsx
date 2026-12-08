// @vitest-environment jsdom
// Renaming or deleting the group whose inbox is on screen: the group inbox follows the new name, and a
// deleted one falls back to All Inboxes on purpose, never by way of the sidebar noticing a lost group.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { renameGroup, deleteGroup } from '../../services/workflows/accountGroupEdits';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  getCachedMailboxes: async () => null,
}));

const accounts = [
  { id: 'studio', name: 'Studio', email: 'studio@example.com', authType: 'password' },
  { id: 'personal', name: 'Personal', email: 'personal@example.com', authType: 'password' },
  { id: 'other', name: 'Other', email: 'other@example.com', authType: 'password' },
];

beforeEach(() => {
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', displayNames: {},
    hiddenAccounts: {}, accountOrder: [], accountColors: {}, unreadPerAccount: {}, expandedFolders: {}, transferHoverEnabled: false,
    accountGroups: { studio: 'Work', personal: 'Work' }, accountGroupList: ['Work'], collapsedAccountGroups: {},
    foldedAccounts: {}, pinnedFolders: {},
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedGroup: 'Work', unifiedFolder: 'INBOX',
    mailboxes: [{ name: 'INBOX', path: 'INBOX', delimiter: '/' }], localFolders: {}, emails: [], localEmails: [],
    connectionStatus: 'connected', folderStatus: {}, folderActivity: {}, accountMailboxes: {},
    setUnifiedInbox: vi.fn(() => Promise.resolve()),
  });
});
afterEach(() => cleanup());

describe('editing the group whose inbox is open', () => {
  it('rename keeps the group inbox open under its new name', async () => {
    render(<Sidebar />);
    let result;
    await act(async () => { result = renameGroup('work', 'Job'); });
    expect(result).toBe('ok');
    const calls = useMailStore.getState().setUnifiedInbox.mock.calls;
    expect(calls).toEqual([[true, 'Job', true]]);
    expect(useMailStore.getState().unifiedGroup).toBe('Job');
  });

  it('rename of another group leaves the open one alone', async () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work', other: 'Home' }, accountGroupList: ['Work', 'Home'] });
    render(<Sidebar />);
    await act(async () => { renameGroup('Home', 'House'); });
    expect(useMailStore.getState().setUnifiedInbox).not.toHaveBeenCalled();
    expect(useMailStore.getState().unifiedGroup).toBe('Work');
  });

  it('a refused rename changes nothing', async () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work', other: 'Home' }, accountGroupList: ['Work', 'Home'] });
    render(<Sidebar />);
    let result;
    await act(async () => { result = renameGroup('Work', 'home'); });
    expect(result).toBe('exists');
    expect(useMailStore.getState().setUnifiedInbox).not.toHaveBeenCalled();
  });

  it('delete falls back to All Inboxes once, on purpose', async () => {
    render(<Sidebar />);
    await act(async () => { deleteGroup('Work'); });
    expect(useMailStore.getState().setUnifiedInbox.mock.calls).toEqual([[true, null, true]]);
    expect(useMailStore.getState().unifiedGroup).toBeNull();
    expect(useSettingsStore.getState().accountGroups).toEqual({});
  });

  it('delete of another group leaves the open one alone', async () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work', other: 'Home' }, accountGroupList: ['Work', 'Home'] });
    render(<Sidebar />);
    await act(async () => { deleteGroup('Home'); });
    expect(useMailStore.getState().setUnifiedInbox).not.toHaveBeenCalled();
  });
});
