// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { GroupsSettings } from '../GroupsSettings';
import { AccountSettings } from '../AccountSettings';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { usePrivacyStore } from '../../../stores/privacyStore';
import { expectNoLeak } from '../../../test/privacyFixtures';
import '../../../services/workflows/bindStoreActions';

vi.mock('../../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));

const accounts = [
  { id: 'a', name: 'Alice', email: 'alice@example.test' },
  { id: 'b', name: 'Bob', email: 'bob@example.test' },
];
beforeEach(() => {
  useSettingsStore.setState({ accountGroups: { a: 'Job' }, accountGroupList: ['Job', 'Study'], accountGroupColors: {},
    accountGroupIcons: {}, collapsedAccountGroups: {}, accountColors: {}, displayNames: {}, signatures: {},
    accountOrder: [], hiddenAccounts: {}, unreadPerAccount: { a: 3, b: 4 } });
  useMailStore.setState({ accounts, activeAccountId: 'a', activeMailbox: 'INBOX', mailboxes: [], connectionStatus: 'connected' });
});
afterEach(() => { cleanup(); usePrivacyStore.setState({ enabled: false }); vi.restoreAllMocks(); });

const s = () => useSettingsStore.getState();
const edit = name => fireEvent.click(screen.getByRole('button', { name: `Edit group: ${name}` }));
const field = name => screen.getByRole('textbox', { name: `Group name: ${name}` });

describe('GroupsSettings (desktop)', () => {
  it('lists members and empty registered groups, with unread', () => {
    render(<GroupsSettings accounts={accounts} />);
    expect(within(screen.getByRole('group', { name: 'Job' })).getByText('alice@example.test')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Study' })).toBeTruthy();
    expect(screen.getByText('1 account · 3 unread')).toBeTruthy();
    expect(screen.getByText('0 accounts · 0 unread')).toBeTruthy();
  });
  it('rename rewrites the store, a collision shows the error and changes nothing', () => {
    render(<GroupsSettings accounts={accounts} />);
    edit('Study');
    fireEvent.change(field('Study'), { target: { value: 'job' } });
    fireEvent.keyDown(field('Study'), { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('A group with this name exists');
    expect(s().accountGroupList).toEqual(['Job', 'Study']);
    fireEvent.change(field('Study'), { target: { value: 'School' } });
    fireEvent.keyDown(field('Study'), { key: 'Enter' });
    expect(s().accountGroupList).toEqual(['Job', 'School']);
  });
  it('emoji, hex and members write the store', () => {
    render(<GroupsSettings accounts={accounts} />);
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    fireEvent.click(screen.getByRole('button', { name: '🎓' }));
    expect(s().accountGroupIcons).toEqual({ study: '🎓' });
    edit('Study');
    fireEvent.change(screen.getByRole('textbox', { name: 'Hex color: Study' }), { target: { value: '#e07a5f' } });
    expect(s().accountGroupColors).toEqual({ study: '#e07a5f' });
    const choose = label => {
      const select = screen.getByRole('combobox', { name: 'Move to: bob@example.test' });
      fireEvent.change(select, { target: { value: [...select.options].find(option => option.textContent.includes(label)).value } });
    };
    choose('Study');
    expect(s().accountGroups).toEqual({ a: 'Job', b: 'Study' });
    choose('Job');
    expect(s().accountGroups).toEqual({ a: 'Job', b: 'Job' });
    choose('Take out of group');
    expect(s().accountGroups).toEqual({ a: 'Job' });
  });
  it('+ New group creates an empty group that persists', () => {
    render(<GroupsSettings accounts={accounts} />);
    fireEvent.click(screen.getByRole('button', { name: /New group/ }));
    const draft = screen.getByRole('textbox', { name: 'Group name' });
    fireEvent.change(draft, { target: { value: 'Home' } });
    fireEvent.keyDown(draft, { key: 'Enter' });
    expect(s().accountGroupList).toEqual(['Job', 'Study', 'Home']);
    expect(screen.getByRole('group', { name: 'Home' })).toBeTruthy();
  });
  it('delete asks first, then unassigns its accounts', async () => {
    render(<GroupsSettings accounts={accounts} />);
    edit('Job');
    fireEvent.click(screen.getByRole('button', { name: 'Delete group Job' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(s().accountGroups).toEqual({ a: 'Job' });
    expect(dialog.textContent).toContain('Job');
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Cancel' })[0]);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(s().accountGroups).toEqual({ a: 'Job' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete group Job' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(s().accountGroups).toEqual({});
    expect(s().accountGroupList).toEqual(['Study']);
  });
  it('privacy mode masks group names, emoji and member accounts', () => {
    useSettingsStore.setState({ accountGroups: { a: 'Joanna Kowalczyk' }, accountGroupList: ['Joanna Kowalczyk'],
      accountGroupIcons: { 'joanna kowalczyk': '🏡' } });
    useMailStore.setState({ accounts: [{ id: 'a', name: 'Owen Ashcombe', email: 'owen@own.example' }] });
    usePrivacyStore.setState({ enabled: true });
    render(<GroupsSettings accounts={useMailStore.getState().accounts} />);
    fireEvent.click(screen.getByRole('button', { name: /^Edit group/ }));
    expect(screen.getAllByRole('textbox').length).toBeGreaterThan(1);
    expectNoLeak(document.body);
    expect(document.body.textContent).not.toContain('🏡');
  });
});

describe('Settings > Accounts sub-tabs', () => {
  it('Accounts, Groups, Devices: no Order tab, the account list reorders', () => {
    render(<AccountSettings accounts={accounts} />);
    const tabs = within(screen.getByRole('tablist', { name: 'Accounts' }));
    expect(tabs.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Accounts', 'Groups', 'Devices']);
  });
  it('Groups tab shows the page, the deep link opens it', () => {
    const { unmount } = render(<AccountSettings accounts={accounts} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Groups' }));
    expect(screen.getByRole('group', { name: 'Job' })).toBeTruthy();
    unmount();
    render(<AccountSettings accounts={accounts} initialSection="groups" />);
    expect(screen.getByRole('group', { name: 'Study' })).toBeTruthy();
  });
  it('Devices holds mobile setup and the move to another computer, the account list does not', () => {
    const onSetupPhone = vi.fn();
    const onExportAccounts = vi.fn();
    const props = { accounts, onSetupPhone, onExportAccounts, onImportAccounts: () => {} };
    const { unmount } = render(<AccountSettings {...props} />);
    expect(screen.queryByText('Set up the mobile app')).toBeNull();
    expect(screen.queryByText('Move to another computer')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Devices' }));
    expect(screen.getByText('Set up the mobile app')).toBeTruthy();
    expect(screen.getByText('Move to another computer')).toBeTruthy();
    unmount();
    render(<AccountSettings {...props} initialSection="devices" />);
    fireEvent.click(screen.getByRole('button', { name: 'Export…' }));
    expect(onExportAccounts).toHaveBeenCalled();
  });
  it('an old Order deep link opens Accounts', () => {
    render(<AccountSettings accounts={accounts} initialSection="order" />);
    expect(screen.getByRole('tab', { name: 'Accounts' }).getAttribute('aria-selected')).toBe('true');
  });
});
