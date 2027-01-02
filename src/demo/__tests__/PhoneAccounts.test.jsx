// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AccountSettings } from '../../components/settings/AccountSettings';
import { SettingsDrilldown, destinationDepth } from '../../components/ui/SettingsDrilldown';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import '../../services/workflows/bindStoreActions';

vi.mock('../../components/ui/SettingsTabs', async () => ({
  SettingsTabs: (await import('../../ui/aria/sharedControls')).SettingsTabs,
}));
vi.mock('../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));

afterEach(cleanup);

it('opens an account from its group and returns through its sections to the list', () => {
  const accounts = [
    { id: 'one', name: 'Studio', email: 'studio@example.test' },
    { id: 'two', name: 'Family', email: 'family@example.test' },
  ];
  useMailStore.setState({ accounts, activeAccountId: 'one' });
  useSettingsStore.setState({ accountGroups: { one: 'Work', two: 'Personal' } });
  const add = vi.fn();
  function Page() {
    const [depth, setDepth] = useState(0);
    const [, setSectionTitle] = useState('');
    return (
      <SettingsDrilldown.Provider value={{ depth, level: 0, push: () => setDepth(depth + 1), setSectionTitle }}>
        <button onClick={() => setDepth(depth - 1)}>Back</button>
        <AccountSettings accounts={accounts} onAddAccount={add} />
      </SettingsDrilldown.Provider>
    );
  }
  render(<Page />);
  expect(screen.getByText('Work')).toBeTruthy();
  expect(screen.getByText('Personal')).toBeTruthy();
  expect(screen.queryByText('Profile')).toBeNull();
  fireEvent.click(screen.getByText('family@example.test'));
  expect(screen.getByRole('heading', { name: 'Family' })).toBeTruthy();
  for (const name of ['Profile', 'Aliases', 'Connection', 'Advanced']) {
    expect(screen.getByRole('button', { name })).toBeTruthy();
  }
  fireEvent.click(screen.getByRole('button', { name: 'Profile' }));
  expect(screen.getByDisplayValue('family@example.test')).toBeTruthy();
  expect(screen.queryByText('Switch account')).toBeNull();
  expect(screen.queryByText('studio@example.test')).toBeNull();
  fireEvent.click(screen.getByText('Back'));
  fireEvent.click(screen.getByText('Back'));
  fireEvent.click(screen.getByText('Add Account'));
  expect(add).toHaveBeenCalledOnce();
});

it('accounts for the extra account list level when opening settings search results', () => {
  expect(destinationDepth('accounts', 'profile', false)).toBe(2);
  expect(destinationDepth('accounts', 'connection', true)).toBe(2);
  expect(destinationDepth('accounts', 'groups', true)).toBe(1);
  expect(destinationDepth('accounts', null, false)).toBe(0);
});

it('says that removing an account on the phone deletes its drafts and unsent mail', () => {
  vi.stubEnv('ARIA_PHONE', 'true');
  useMailStore.setState({ accounts: [{ id: 'one', name: 'Studio', email: 'studio@example.test' }], activeAccountId: 'one' });
  render(<AccountSettings accounts={[{ id: 'one', name: 'Studio', email: 'studio@example.test' }]} initialAccountId="one" initialSection="advanced" />);
  fireEvent.click(screen.getByRole('button', { name: /Remove/ }));
  expect(screen.getByTestId('account-remove-confirm').textContent).toContain('Drafts and unsent mail');
  vi.unstubAllEnvs();
});
