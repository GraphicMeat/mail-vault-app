// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { useMailStore } from '../../stores/mailStore';
import { watchConnection } from '../workspace';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), listen: vi.fn(), takeNotificationTap: vi.fn(), DaemonError: Error }));

// The account row and its notice read the desktop's connection fields, which only the desktop's own
// workflows wrote: on the phone every account said "Connecting" for good, and a server that was
// down or refused the password was never named.
const mail = () => useMailStore.getState();
let engine, stop;
beforeEach(() => {
  stop?.();
  useMailStore.setState({ activeAccountId: 'a', connectionStatus: 'disconnected', connectionError: null, connectionErrorType: null, connectionErrorCode: null });
  engine = create(() => ({ accounts: [{ id: 'a' }, { id: 'b' }], syncState: {} }));
  stop = watchConnection(engine);
});
const report = (id, state, code = null) => engine.setState(s => ({ syncState: { ...s.syncState, [id]: { state, code } } }));

// The refresh icon turns for a running pass (syncSpinner); the account row has nothing to add.
it('is connected before, during and after a pass that ends well', () => {
  expect(mail().connectionStatus).toBe('connected');
  report('a', 'syncing');
  expect(mail().connectionStatus).toBe('connected');
  report('a', 'idle');
  expect(mail().connectionStatus).toBe('connected');
});

it.each([
  ['AUTH_FAILED', 'serverError', 'auth'], ['TLS_FAILED', 'serverError', 'tls'],
  ['NEEDS_AUTH', 'oauthExpired', null], ['TIMEOUT', 'timeout', null], ['HOST_UNREACHABLE', 'serverError', null],
])('names what a pass ran into: %s', (code, type, errorCode) => {
  report('a', 'error', code);
  expect(mail()).toMatchObject({ connectionStatus: 'error', connectionErrorType: type, connectionErrorCode: errorCode });
  expect(mail().connectionError).not.toContain('mobile.error');
  // The notice stays while the next try runs, and goes when it ends well.
  report('a', 'syncing');
  expect(mail().connectionStatus).toBe('error');
  report('a', 'idle');
  expect(mail()).toMatchObject({ connectionStatus: 'connected', connectionError: null, connectionErrorType: null, connectionErrorCode: null });
});

it('says there is no internet when the phone is offline', () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  report('a', 'error', 'HOST_UNREACHABLE');
  expect(mail().connectionErrorType).toBe('offline');
  online.mockRestore();
});

it('is about the account on screen', () => {
  report('b', 'error', 'TIMEOUT');
  expect(mail().connectionStatus).toBe('connected');
  useMailStore.setState({ activeAccountId: 'b' });
  expect(mail().connectionStatus).toBe('error');
  report('a', 'syncing');
  useMailStore.setState({ activeAccountId: 'a' });
  expect(mail().connectionStatus).toBe('connected');
});

it('knows of a sign-in or password refused before the app was closed', () => {
  engine.setState({ accounts: [{ id: 'a', authRefused: true }] });
  expect(mail()).toMatchObject({ connectionStatus: 'error', connectionErrorCode: 'auth' });
});

it('knows every account that could not be reached, for All Inboxes', () => {
  report('b', 'error', 'TIMEOUT');
  expect(mail().failingAccounts).toEqual({ b: true });
  // The next try keeps the mark until it ends.
  report('b', 'syncing');
  expect(mail().failingAccounts).toEqual({ b: true });
  report('b', 'idle');
  expect(mail().failingAccounts).toEqual({});
  engine.setState({ accounts: [{ id: 'a', needsAuth: true }, { id: 'b' }] });
  expect(mail().failingAccounts).toEqual({ a: true });
});
