// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { useMailStore } from '../mailStore';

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
