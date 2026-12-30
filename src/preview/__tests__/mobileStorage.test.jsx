// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { daemonCall } from '../../mobile/transport';
import { hydratePhone } from '../storage';
import { useSettingsStore } from '../../stores/settingsStore';
import MobileStorage from '../../ui/mail/MobileStorage';
import { useMobileStoragePrefs } from '../../components/settings/mobileStoragePrefs';

const { removeAccount, closeEmail } = vi.hoisted(() => ({ removeAccount: vi.fn(), closeEmail: vi.fn() }));
vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn() }));
vi.mock('../../stores/mailStore', () => ({
  useMailStore: { getState: () => ({ removeAccount, closeEmail }) },
}));
vi.mock('../../stores/safeStorage', () => import('../storage'));

const accounts = [
  { id: 'one', email: 'one@example.test' },
  { id: 'two', email: 'two@example.test' },
];
const upgrade = vi.fn();
let prefs, offline, state, index;
beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.clearAllMocks();
  prefs = {
    theme: 'light',
    searchIndexBodies: true,
    searchIndexAttachments: true,
    searchIndexImageText: true,
    searchMailboxConcurrency: 3,
    fetchMode: 'keepRecent',
  };
  offline = {
    premium: true,
    network: {},
    accounts: accounts.map((a) => ({
      accountId: a.id,
      window: '3m',
      effectiveWindow: '3m',
      messages: 10,
      processed: 10,
      offline: 10,
      bodiesBytes: 100,
      attachmentsBytes: 50,
    })),
  };
  state = { backgroundDownload: true };
  index = { available: true, imageTextSupported: true, total: 20, indexed: 20, sizeBytes: 200 };
  daemonCall.mockImplementation(async (method, args = {}) => {
    switch (method) {
      case 'mobile.accounts.list':
        return { accounts };
      case 'mobile.accountSettings.get':
        return {};
      case 'mobile.ai.status':
        return {};
      case 'mobile.prefs.get':
        return prefs;
      case 'mobile.prefs.set':
        return Object.assign(prefs, args);
      case 'mobile.settings.get':
        return state;
      case 'mobile.settings.set':
        return Object.assign(state, args);
      case 'mobile.search.status':
        return index;
      case 'mobile.search.rebuild':
        return { ok: true };
      case 'mobile.offline.get':
        return offline;
      case 'mobile.storage.get':
        return { totalBytes: 600, databaseBytes: 200, searchBytes: 100, logsBytes: 50, cacheBytes: 250 };
      case 'mobile.offline.set': {
        const entry = offline.accounts.find((a) => a.accountId === args.accountId);
        return Object.assign(entry, { window: args.window, effectiveWindow: args.window });
      }
      case 'mobile.offline.clear':
        offline.cleared = true;
        return { cleared: true };
      case 'mobile.offline.downloadNow':
        offline.cleared = false;
        return { queued: true };
      default:
        throw new Error(method);
    }
  });
  await hydratePhone();
  await useSettingsStore.persist.rehydrate();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
async function open() {
  const Mounted = (props) => <MobileStorage {...props} prefs={useMobileStoragePrefs()} />;
  render(<Mounted accounts={accounts} onUpgrade={upgrade} />);
  await screen.findByTestId('download-mode');
}
const click = async (node) =>
  act(async () => {
    fireEvent.click(node);
  });
const button = (name, root = screen) => root.getByRole('button', { name });
it('changes engine settings and route-specific controls, including per-account windows', async () => {
  await open();
  await click(screen.getByTestId('search-index-bodies'));
  expect(prefs.searchIndexBodies).toBe(false);
  await click(screen.getByTestId('search-index-image-text'));
  expect(prefs.searchIndexImageText).toBe(false);
  await click(screen.getByTestId('search-index-attachments'));
  expect(prefs.searchIndexAttachments).toBe(false);
  expect(screen.getByTestId('search-index-image-text').disabled).toBe(true);
  await act(async () =>
    fireEvent.change(screen.getByTestId('search-mailbox-concurrency'), { target: { value: '5' } }),
  );
  expect(prefs.searchMailboxConcurrency).toBe(5);
  await click(screen.getByTestId('search-index-rebuild'));
  expect(daemonCall.mock.calls.some(([m]) => m === 'mobile.search.rebuild')).toBe(true);
  await click(document.querySelector('[data-mv-offline] [role="switch"]'));
  expect(state.backgroundDownload).toBe(false);
  await click(document.querySelector('[data-mv-offline-account="one"] [role="radio"]'));
  expect(offline.accounts.map((a) => a.window)).toEqual(['1m', '3m']);
  for (const [mode, name] of [
    ['onDemand', 'On Demand'],
    ['indexOnly', 'Search index only'],
    ['hoarder', 'Keep everything (Hoarder)'],
    ['keepRecent', 'Keep Recent'],
  ]) {
    await click(screen.getByRole('radio', { name }));
    expect(prefs.fetchMode).toBe(mode);
    expect(!!document.querySelector('[data-mv-download-now]')).toBe(mode !== 'onDemand');
    expect(!!document.querySelector('[data-mv-offline-account]')).toBe(mode !== 'onDemand');
  }
  expect(offline.accounts[0].window).toBe('1m');
});
it('requires explicit consent for both operations and leaves the account list alone when clearing', async () => {
  await open();
  for (const name of ['Clear offline mail', 'Remove all accounts']) {
    await click(button(name));
    await click(button('Cancel', within(screen.getByRole('alertdialog'))));
    expect(removeAccount).not.toHaveBeenCalled();
    expect(offline.cleared).toBeUndefined();
  }
  await click(button('Clear offline mail'));
  await click(button('Clear offline mail', within(screen.getByRole('alertdialog'))));
  expect(daemonCall).toHaveBeenCalledWith('mobile.offline.clear', { accountIds: ['one', 'two'] });
  expect(closeEmail).toHaveBeenCalled();
  expect(removeAccount).not.toHaveBeenCalled();
  await click(button('Download now'));
  expect(offline.cleared).toBe(false);
  await click(button('Remove all accounts'));
  await click(button('Remove all accounts', within(screen.getByRole('alertdialog'))));
  expect(removeAccount.mock.calls).toEqual([['one'], ['two']]);
});
it('uses the engine entitlement and capability, including without native OCR', async () => {
  offline.premium = false;
  index.imageTextSupported = false;
  await open();
  expect(screen.getByTestId('search-index-image-text').disabled).toBe(true);
  expect(screen.getByTestId('search-mailbox-concurrency').value).toBe('1');
  expect(screen.getByTestId('search-mailbox-concurrency').disabled).toBe(true);
  await click(screen.getByRole('radio', { name: 'Keep everything (Hoarder)' }));
  await click(screen.getByTestId('search-index-attachments'));
  expect(upgrade).toHaveBeenCalledTimes(2);
  expect(prefs.fetchMode).toBe('keepRecent');
});
