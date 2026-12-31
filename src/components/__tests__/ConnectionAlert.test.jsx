// @vitest-environment jsdom
//
// The phone's sidebar, with the connection notice in it, is hidden behind a button: an account that
// stopped syncing said so nowhere on screen, and its views only looked as if no new mail had come.

import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ConnectionAlert } from '../ConnectionAlert';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('framer-motion', async importOriginal => ({ ...await importOriginal(), AnimatePresence: ({ children }) => children }));

const REFUSED = { type: 'serverError', code: 'auth', message: 'Password refused', held: true, at: 1 };
const LAPSED = { type: 'oauthExpired', code: null, message: 'Sign in again', held: true, at: 1 };
const TIMEOUT = { type: 'timeout', code: null, message: 'Too slow', held: false, at: 1 };
const OFFLINE = { type: 'offline', code: null, message: 'No internet', held: false, at: 1 };

const { refreshAllAccounts: realRefresh } = useMailStore.getState();
const refreshAllAccounts = vi.fn(async () => {});
const nativeReconnect = vi.fn(async () => ({ ok: true }));
const onOpenAccounts = vi.fn();
const fails = failingAccounts => act(() => useMailStore.setState({ failingAccounts }));
const wait = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = props => render(<ConnectionAlert onOpenAccounts={onOpenAccounts} {...props} />);
const dialog = () => screen.queryByRole('dialog');
const banner = () => screen.queryByTestId('connection-alert');
const press = name => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const dismiss = () => act(async () => { fireEvent.click(screen.getAllByRole('button', { name: t('common.close') })[0]); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useSettingsStore.setState({ connectionAlertsShownAt: {}, hiddenAccounts: {} });
  useMailStore.setState({
    accounts: [{ id: 'a', email: 'a@example.com', authType: 'password' }, { id: 'g', email: 'g@example.com', authType: 'oauth2' }],
    failingAccounts: {}, refreshAllAccounts, nativeReconnect,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useMailStore.setState({ failingAccounts: {}, refreshAllAccounts: realRefresh, nativeReconnect: undefined });
});

it('names the account and the reason soon after a refused password, and tries it again', async () => {
  show();
  fails({ a: REFUSED });
  expect(dialog()).toBeNull();
  await wait(3000);
  expect(dialog().textContent).toContain('a@example.com');
  expect(dialog().textContent).toContain('Password refused');
  await press(t('common.retry'));
  expect(refreshAllAccounts).toHaveBeenCalledWith({ accountId: 'a' });
  // The try runs until the account reports again; refused again, the question is still there.
  expect(screen.getByRole('button', { name: t('common.retry') }).disabled).toBe(true);
  fails({ a: { ...REFUSED, at: 2 } });
  expect(screen.getByRole('button', { name: t('common.retry') }).disabled).toBe(false);
  // It worked: nothing left to say.
  fails({});
  expect(dialog()).toBeNull();
  expect(banner()).toBeNull();
});

it('leads to the password field', async () => {
  show();
  fails({ a: REFUSED });
  await wait(3000);
  await press(t('sidebar.enterPassword'));
  expect(onOpenAccounts).toHaveBeenCalledWith('a', 'connection');
  expect(dialog()).toBeNull();
});

it('signs a provider account in again from there', async () => {
  show();
  fails({ g: LAPSED });
  await wait(3000);
  expect(screen.queryByRole('button', { name: t('common.retry') })).toBeNull();
  await press(t('sidebar.reconnect'));
  expect(nativeReconnect).toHaveBeenCalledWith('g');
});

it('asks for a new sign-in, not a password, when a provider account is refused', async () => {
  show();
  fails({ g: { ...REFUSED, held: false } });
  await wait(120_000);
  expect(dialog().textContent).toContain(t('mobile.error.NEEDS_AUTH'));
  expect(dialog().textContent).not.toContain('Password refused');
});

it('says why a new sign-in did not work', async () => {
  nativeReconnect.mockResolvedValueOnce({ ok: false, code: 'NO_BROWSER' });
  show();
  fails({ g: LAPSED });
  await wait(3000);
  await press(t('sidebar.reconnect'));
  expect(dialog().textContent).toContain(t('mobile.error.NO_BROWSER'));
});

it('checks a slow server once more and stays quiet when that heals it', async () => {
  show();
  fails({ a: TIMEOUT });
  await wait(30_000);
  expect(refreshAllAccounts).toHaveBeenCalledWith({ accountId: 'a' });
  expect(dialog()).toBeNull();
  fails({});
  await wait(300_000);
  expect(dialog()).toBeNull();
  expect(refreshAllAccounts).toHaveBeenCalledTimes(1);
});

it('speaks up when a server stays out of reach, whatever each try ran into', async () => {
  show();
  fails({ a: TIMEOUT });
  await wait(60_000);
  fails({ a: { ...TIMEOUT, type: 'serverError', message: 'No answer', at: 2 } });
  await wait(60_000);
  expect(dialog().textContent).toContain('No answer');
});

it('leaves a phone without internet, and a hidden account, alone', async () => {
  useSettingsStore.setState({ hiddenAccounts: { g: true } });
  show();
  fails({ a: OFFLINE, g: LAPSED });
  await wait(600_000);
  expect(dialog()).toBeNull();
  expect(banner()).toBeNull();
});

it('asks once a day, then keeps a line on screen that opens it again', async () => {
  const view = show();
  fails({ a: REFUSED });
  await wait(3000);
  await dismiss();
  expect(dialog()).toBeNull();
  expect(banner().textContent).toContain('a@example.com');
  // The app started again the same day.
  view.unmount();
  show();
  await wait(3000);
  expect(dialog()).toBeNull();
  await press(t('sidebar.details'));
  expect(dialog()).not.toBeNull();
  await dismiss();
  cleanup();
  vi.setSystemTime(Date.now() + 25 * 3600_000);
  show();
  await wait(3000);
  expect(dialog()).not.toBeNull();
});

it('waits for the end of a message being written', async () => {
  const view = show({ quiet: true });
  fails({ a: REFUSED });
  await wait(3000);
  expect(dialog()).toBeNull();
  view.rerender(<ConnectionAlert onOpenAccounts={onOpenAccounts} />);
  expect(dialog()).not.toBeNull();
});

it('stays out of the desktop, whose sidebar says it', async () => {
  show();
  fails({ a: true });
  await wait(600_000);
  expect(banner()).toBeNull();
});
