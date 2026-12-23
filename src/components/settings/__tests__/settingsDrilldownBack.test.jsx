// @vitest-environment jsdom
// The phone's Settings drill-down shares one scroller between levels. Back from a long page that
// was scrolled down (Appearance > Sidebar) left its offset on the short page above: WebKit drew
// that page blank until a second Back (the Duo, 12-19). Back starts the level above at its top.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { SettingsPage } from '../../SettingsPage';
import '../../../services/workflows/bindStoreActions';

vi.mock('../../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));
// Opening Billing asks for prices: no test here may reach the billing service.
vi.mock('../../../services/billingApi', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchPricing: () => new Promise(() => {}),
  fetchSubscriptionStatus: () => new Promise(() => {}),
  getClientInfo: () => new Promise(() => {}),
}));
// The phone build's controls (src/ui/aria/resolve.js), on a phone.
vi.mock('../../ui/SettingsPickers', async () => ({ ...(await import('../../../ui/aria/SettingsPickers.jsx')), usePhone: () => true }));
vi.mock('../../ui/SettingsTabs', async () => await import('../../../ui/aria/sharedControls'));
vi.mock('../../ui/SegmentedChoice', async () => await import('../../../ui/aria/sharedControls'));
vi.mock('../../ui/ChoiceCards', async () => await import('../../../ui/aria/sharedControls'));
vi.mock('../../ui/SettingsForm', async () => await import('../../../ui/aria/sharedControls'));

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useMailStore.setState({ accounts: [], activeAccountId: null });
  useSettingsStore.setState({ settingsAdvanced: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens the level above at its top after Back from a scrolled page', async () => {
  render(<SettingsPage onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /^Appearance/ }));
  fireEvent.click(await screen.findByRole('button', { name: /^Sidebar/ }));
  const content = screen.getByTestId('settings-content');
  content.scrollTop = 2990;
  expect(content.scrollTop).toBe(2990);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back' })); });
  expect(await screen.findByRole('button', { name: /^Sidebar/ })).toBeTruthy();
  expect(screen.getByTestId('settings-content').scrollTop).toBe(0);
});

// A link into Settings (compose's Upgrade opens Billing) left the letter on Back for the list of
// settings, which nobody had opened. Back on the page a link opened closes Settings.
const back = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back' })); });
const page = () => screen.getByTestId('settings-content').dataset.page;

it('closes Settings on Back from the page a link opened', async () => {
  const onClose = vi.fn();
  render(<SettingsPage onClose={onClose} initialTab="billing" />);
  await back();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('closes Settings on Back from a section a link opened', async () => {
  const onClose = vi.fn();
  render(<SettingsPage onClose={onClose} initialTab="appearance" initialSection="sidebar" />);
  await back();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('returns to the linked page before it closes Settings', async () => {
  const onClose = vi.fn();
  render(<SettingsPage onClose={onClose} initialTab="billing" />);
  fireEvent.click(screen.getAllByRole('button', { name: /^Open/ })[0]);
  expect(page()).toBe('backup');
  await back(); // the Backup page itself, above its Schedule section
  expect(page()).toBe('backup');
  await back();
  expect(onClose).not.toHaveBeenCalled();
  expect(page()).toBe('billing');
  await back();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('returns to the list of settings from a page opened there', async () => {
  const onClose = vi.fn();
  render(<SettingsPage onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: /^Billing/ }));
  await back();
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /^Appearance/ })).toBeTruthy();
});

// Add account takes Settings' place and gives it back on its page. The list was on the way in, so
// Back leads there; it closed Settings instead.
it('returns to the list of settings after a window opened from a page closes', async () => {
  const onAddAccount = vi.fn();
  const { unmount } = render(<SettingsPage onClose={() => {}} onAddAccount={onAddAccount} />);
  fireEvent.click(screen.getByRole('button', { name: /^Accounts/ }));
  fireEvent.click(await screen.findByRole('button', { name: /Add Account/ }));
  expect(onAddAccount).toHaveBeenCalledWith({ fromList: true });
  unmount();

  const onClose = vi.fn();
  render(<SettingsPage onClose={onClose} initialTab="accounts" initialFromList />);
  await back();
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /^Appearance/ })).toBeTruthy();
});

// Removing an account left the next account's Advanced page open under the finger, its own
// Remove button in the same place. The list of accounts is what is left to see.
it('returns to the list of accounts after one is removed', async () => {
  const accounts = [
    { id: 'studio', name: 'Studio', email: 'studio@example.test', password: 'x', imapHost: 'imap.example.test' },
    { id: 'personal', name: 'Personal', email: 'personal@example.test', password: 'x', imapHost: 'imap.example.test' },
  ];
  const original = useMailStore.getState().removeAccount;
  const removeAccount = vi.fn(async () => { useMailStore.setState({ accounts: [accounts[1]] }); return {}; });
  useMailStore.setState({ accounts, activeAccountId: 'studio', removeAccount });
  try {
    render(<SettingsPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /^Accounts/ }));
    fireEvent.click((await screen.findAllByRole('button', { name: /studio@example\.test/ })).at(-1));
    fireEvent.click(await screen.findByRole('button', { name: /^Advanced/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove This Account' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove' })); });
    expect(removeAccount).toHaveBeenCalledWith('studio');
    expect(screen.queryByRole('button', { name: 'Remove This Account' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /personal@example\.test/ }).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('button', { name: /studio@example\.test/ })).toEqual([]);
  } finally {
    useMailStore.setState({ removeAccount: original });
  }
});

// Opened on one account's page by a link, Back returns to that page: with the account gone it
// would be the next account's, its Remove button and all.
it('does not go back into another account after the linked one is removed', async () => {
  const accounts = ['studio', 'personal'].map(id => ({ id, name: id, email: `${id}@example.test`, password: 'x', imapHost: 'imap.example.test' }));
  const original = useMailStore.getState().removeAccount;
  const removeAccount = vi.fn(async () => { useMailStore.setState({ accounts: [accounts[1]] }); return {}; });
  const onClose = vi.fn();
  useMailStore.setState({ accounts, activeAccountId: 'studio', removeAccount });
  try {
    render(<SettingsPage onClose={onClose} initialTab="accounts" initialSection="advanced" initialAccountId="studio" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove This Account' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove' })); });
    expect(screen.queryByRole('button', { name: 'Remove This Account' })).toBeNull();
    await back();
    expect(screen.queryByRole('button', { name: 'Remove This Account' })).toBeNull();
  } finally {
    useMailStore.setState({ removeAccount: original });
  }
});
