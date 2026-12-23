// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest';
// Before the phone connects, as in phone.js.
import '../../services/workflows/bindStoreActions';
import { act, renderHook } from '@testing-library/react';
import { useOverlayPages } from '../../hooks/app/useOverlayPages';
import { useNotesStore } from '../../stores/notesStore';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSettingsStore as settings } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { connectPhone } from '../workspace';

// As in the phone build: the desktop's daemon calls go through the bridge.
vi.mock('../../services/daemonClient', () => import('../transport'));

// A tapped notification follows the desktop's rule (openNotified): the message opens, in the view
// that holds it. The shell says so with `mobile.notification.open`, the app already open or not.
const taps = [];
let emit;
const row = (accountId, uid) => ({ accountId, folder: 'INBOX', uid, subject: `m${uid}`, from: { address: 'x@y' }, messageId: `<${uid}@x>`, dateMs: 1788825600000, flags: [] });
beforeAll(async () => {
  ({ emit } = installMockEngine());
  const { core } = window.__TAURI__;
  const { invoke } = core;
  core.invoke = async (command, args) => {
    if (command === 'mobile_notification_take') return taps.shift() ?? null;
    if (args?.method === 'mobile.views.holding') return { available: true, viewIds: args.params.uid === 7 ? ['v'] : [], messageId: `<${args.params.uid}@x>` };
    if (args?.method === 'mobile.views.evaluate') return { available: true, rows: [row(mail.getState().accounts[1].id, 7)], total: 1, cursor: null };
    if (args?.method === 'mobile.messages.thread') return { rows: [row(args.params.accountId, args.params.uid)] };
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn() });
  settings.setState({ sidebarHidden: { views: false } });
  useViewStore.setState({ views: [{ id: 'v', def: {} }], loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});

it('opens a message tapped with the app on screen, in the view that holds it', async () => {
  const second = mail.getState().accounts[1].id;
  taps.push({ accountId: second, folder: 'INBOX', uid: 7 });
  emit('mobile.notification.open', null);
  await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 7, _accountId: second }));
  expect(useViewStore.getState().activeViewId).toBe('v');
});

it('opens one no view holds in its folder', async () => {
  const first = mail.getState().accounts[0].id;
  taps.push({ accountId: first, folder: 'INBOX', uid: 1 });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 1, _accountId: first }));
  expect(useViewStore.getState().activeViewId).toBe(null);
  expect(mail.getState()).toMatchObject({ activeAccountId: first, activeMailbox: 'INBOX', unifiedInbox: false });
});

it('leaves the page open over the mail first, as a desktop click does', async () => {
  const second = mail.getState().accounts[1].id;
  const { result, unmount } = renderHook(() => useOverlayPages());
  act(() => useNotesStore.setState({ isOpen: true }));
  expect(result.current.overlayOpen).toBe(true);
  taps.push({ accountId: second, folder: 'INBOX', uid: 7 });
  await act(async () => { emit('mobile.notification.open', null); });
  await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 7, _accountId: second }));
  expect(result.current.overlayOpen).toBe(false);
  unmount();
});
