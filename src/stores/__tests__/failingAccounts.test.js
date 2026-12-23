// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { useMailStore } from '../mailStore';
import { serverVerifiedPatch } from '../slices/syncSlice';

const state = () => useMailStore.getState();
beforeEach(() => useMailStore.setState({ activeAccountId: 'a', connectionStatus: 'disconnected', failingAccounts: {} }));

it('follows what each refresh said of its accounts, and forgets one that connects', () => {
  state().noteAccountResults([{ accountId: 'a', success: false }, { accountId: 'b', success: false }, { accountId: 'c', success: true }]);
  expect(state().failingAccounts).toEqual({ a: true, b: true });
  // One folder of an account that fails is that account failing.
  state().noteAccountResults([{ accountId: 'b', success: true }, { accountId: 'b', success: false }]);
  expect(state().failingAccounts).toEqual({ a: true, b: true });
  state().noteAccountResults([{ accountId: 'b', success: true }]);
  expect(state().failingAccounts).toEqual({ a: true });
  useMailStore.setState({ connectionStatus: 'connected' });
  expect(state().failingAccounts).toEqual({});
});

// Opened from another account: connected before and after.
it('forgets an account whose mail loads, though the connection never showed as lost', () => {
  useMailStore.setState({ connectionStatus: 'connected' });
  state().noteAccountResults([{ accountId: 'a', success: false }, { accountId: 'b', success: false }]);
  useMailStore.setState({ connectionStatus: 'connected', loading: false });
  expect(state().failingAccounts).toEqual({ a: true, b: true });
  useMailStore.setState(serverVerifiedPatch());
  expect(state().failingAccounts).toEqual({ b: true });
  useMailStore.setState({ activeAccountId: 'b' });
  expect(state().failingAccounts).toEqual({ b: true });
  useMailStore.setState(serverVerifiedPatch());
  expect(state().failingAccounts).toEqual({});
});
