// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMailStore as mail } from '../../stores/mailStore';
import { useViewStore } from '../../stores/viewStore';
import { resolveErrorToastProps } from '../../utils/errorToast';
import { connectPhone } from '../workspace';

// What the engine reports on its own (a change the server refused, a daily limit near) went to the
// phone store's one-line notice, which no page of this UI draws: the row came back without a word.
beforeAll(async () => {
  installMockEngine();
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});
beforeEach(() => mail.setState({ error: null }));
const emit = (name, payload) => window.__MV_MOCK.emit(name, payload);

it('says that the server refused a change, each time', () => {
  emit('mobile.action.result', { outcome: 'dropped', reason: 'REFUSED' });
  expect(mail.getState().error).toBe("A change couldn't be made: the server refused it.");
  mail.setState({ error: null });
  emit('mobile.action.result', { outcome: 'dropped', reason: 'REFUSED' });
  expect(mail.getState().error).toBe("A change couldn't be made: the server refused it.");
});

it('warns of a daily limit near, as a warning', () => {
  const { id, email } = mail.getState().accounts[0];
  emit('mobile.usage.warning', { accountId: id, direction: 'download', percent: 81 });
  const ui = mail.getState();
  expect(ui.error).toBe(`${email} has used 81% of its daily download limit`);
  expect(resolveErrorToastProps(ui).type).toBe('warning');
});

it('leaves an unsent message to its own bubble', () => {
  emit('mobile.send.result', { id: 'x', outcome: 'failed' });
  expect(mail.getState().error).toBeNull();
});
