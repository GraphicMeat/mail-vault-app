// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../services/transport.js', () => ({ send: vi.fn().mockResolvedValue(undefined) }));
const { loadAccountMailboxes } = vi.hoisted(() => ({ loadAccountMailboxes: vi.fn(async () => {}) }));
vi.mock('../../../services/workflows/accountMailboxes', () => ({ loadAccountMailboxes }));

import '../../../services/workflows/bindStoreActions';
const { NotificationSettings } = await import('../NotificationSettings');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');

const account = { id: 'g1', email: 'me@gmail.test' };
const folders = () => screen.queryAllByRole('checkbox').map(box => box.closest('label').textContent);
const open = () => {
  render(<NotificationSettings accounts={[account]} />);
  fireEvent.click(screen.getByText('me@gmail.test'));
};
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("offers the account's own folders and saves the path the server uses", () => {
  useMailStore.setState({ accounts: [account], accountMailboxes: { g1: [
    { path: 'INBOX', name: 'INBOX' },
    { path: '[Gmail]', name: '[Gmail]', noselect: true, delimiter: '/', children: [{ path: '[Gmail]/Gesendet', name: 'Gesendet', delimiter: '/' }] },
    { path: 'Projects', name: 'Projects' },
  ] } });
  open();
  expect(folders()).toEqual(['INBOX', 'Gesendet', 'Projects']);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Gesendet' }));
  expect(useSettingsStore.getState().notificationSettings.accounts.g1.folders).toEqual(['INBOX', '[Gmail]/Gesendet']);
});

it('asks for the folders of an account nothing has read yet, and offers the Inbox meanwhile', () => {
  useMailStore.setState({ accounts: [account], accountMailboxes: {} });
  useSettingsStore.getState().setAccountNotificationFolders('g1', ['INBOX']);
  open();
  expect(loadAccountMailboxes).toHaveBeenCalledWith('g1', { ask: true });
  expect(folders()).toEqual(['INBOX']);
});

it.each([['MacIntel', false, true], ['Win32', false, false], ['Linux armv8l', true, true]])(
  'on %s (phone: %s) the badge count shows: %s', (platform, phone, shown) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    if (phone) vi.stubEnv('ARIA_PHONE', 'true');
    render(<NotificationSettings accounts={[]} />);
    expect(!!screen.queryByText('Show badge count')).toBe(shown);
  });
