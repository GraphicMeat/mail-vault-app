// @vitest-environment jsdom
// The phone keeps mail back to a chosen date. A folder whose mail is all older is not an empty one:
// the list says so and leads to the setting that brings it.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: () => ({
  scrollToIndex: vi.fn(), measure: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 0, getVirtualItems: () => [],
}) }));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  getCachedMailboxes: async () => null,
}));

const { t } = await import('../../i18n');
const { useMailStore } = await import('../../stores/mailStore');
const { EmailList } = await import('../EmailList');

beforeEach(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useMailStore.setState({
    accounts: [{ id: 'a', email: 'a@x.test' }], activeAccountId: 'a', activeMailbox: 'INBOX', unifiedInbox: false,
    mailboxes: [], emails: [], localEmails: [], sortedEmails: [], loading: false, totalEmails: 0, viewMode: 'all',
    connectionStatus: 'connected', settingsRequest: null,
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMailStore.setState({ olderOnServer: 0 }); });

it('says the mail is older than the phone keeps, and opens Storage', () => {
  useMailStore.setState({ olderOnServer: 21 });
  render(<EmailList layoutMode="three-column" />);
  expect(screen.queryByText(t('list.noEmailsFolder'))).toBeNull();
  expect(screen.getByText(t('mobile.list.older'))).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: t('mobile.list.keepMore') }));
  expect(useMailStore.getState().settingsRequest).toMatchObject({ tab: 'storage' });
});

it('calls a folder with no mail anywhere empty', () => {
  render(<EmailList layoutMode="three-column" />);
  expect(screen.getByText(t('list.noEmailsFolder'))).toBeTruthy();
});
