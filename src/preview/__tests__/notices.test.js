// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { resolveErrorToastProps } from '../../utils/errorToast';
import { connectPhone } from '../workspace';

// What the engine reports on its own (a change the server refused, a daily limit near) went to the
// phone store's one-line notice, which no page of this UI draws: the row came back without a word.
beforeAll(async () => {
  installMockEngine();
  // As a code from a computer that never had the lessons left it: off, and no day to count from.
  useSettingsStore.setState({ tipMessages: false, tipsStartedAt: null });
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

it('tells of copies a delete everywhere kept for want of proof', () => {
  emit('mobile.action.result', { outcome: 'done' });
  expect(mail.getState().error).toBeNull();
  emit('mobile.action.result', { outcome: 'done', copiesKept: 1 });
  expect(mail.getState().error).toBe('1 possible copy in another folder was kept: it could not be proved to be the same email.');
  // The next folder of the same delete: told together.
  emit('mobile.action.result', { outcome: 'done', copiesKept: 2 });
  expect(mail.getState().error).toMatch(/^3 possible copies in other folders were kept/);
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

// Accounts here since before the lessons came to the phone never passed the adding that starts them.
it('starts the onboarding lessons for accounts already on the phone, the first one due now', () => {
  expect(useSettingsStore.getState().tipsStartedAt).toBeLessThanOrEqual(Date.now() - 24 * 60 * 60 * 1000);
  expect(useSettingsStore.getState().tipMessages).toBe(true);
});
