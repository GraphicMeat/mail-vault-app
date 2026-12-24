// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest';
// Before the phone connects, as in phone.js.
import '../../services/workflows/bindStoreActions';
import { createElement } from 'react';
import { act, render, renderHook, screen } from '@testing-library/react';
import { FocusLock } from '../../components/FocusLock';
import { useOverlayPages } from '../../hooks/app/useOverlayPages';
import { useComposeWindows } from '../../hooks/app/useComposeWindows';
import { useNotesStore } from '../../stores/notesStore';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useFocusStore } from '../../stores/focusStore';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSettingsStore as settings } from '../../stores/settingsStore';
import { useViewHideStore } from '../../stores/viewHideStore';
import { useViewStore } from '../../stores/viewStore';
import { connectPhone } from '../workspace';

// As in the phone build: the desktop's daemon calls go through the bridge.
vi.mock('../../services/daemonClient', () => import('../transport'));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: { getByLabel: vi.fn(async () => null) } }));
vi.mock('@tauri-apps/api/event', () => ({ emitTo: vi.fn(), listen: vi.fn(async () => () => {}) }));

// A tapped notification follows the desktop's rule (openNotified): the message opens, in the view
// that holds it. The shell says so with `mobile.notification.open`, the app already open or not.
const taps = [];
const GONE = 404;
// What `mobile.views.setHidden` answers: the mail a view holds and its folder leaves out.
let members = {};
let emit;
const row = (accountId, uid) => ({ accountId, folder: 'INBOX', uid, subject: `m${uid}`, from: { address: 'x@y' }, messageId: `<${uid}@x>`, dateMs: 1788825600000, flags: [] });
beforeAll(async () => {
  ({ emit } = installMockEngine());
  const { core } = window.__TAURI__;
  const { invoke } = core;
  core.invoke = async (command, args) => {
    if (command === 'mobile_notification_take') return taps.shift() ?? null;
    if (args?.method === 'mobile.views.holding') return { available: true, viewIds: { 7: ['v'], 8: ['v', 'w'] }[args.params.uid] || [], messageId: `<${args.params.uid}@x>` };
    if (args?.method === 'mobile.views.setHidden') return { available: true, members };
    if (args?.method === 'mobile.views.evaluate') return { available: true, rows: [7, 8].map(uid => row(mail.getState().accounts[1].id, uid)), total: 2, cursor: null };
    if (args?.method === 'mobile.messages.thread') return { rows: args.params.uid === GONE ? [] : [row(args.params.accountId, args.params.uid)] };
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn() });
  settings.setState({ sidebarHidden: { views: false } });
  useViewStore.setState({ views: [{ id: 'v', def: {} }, { id: 'w', def: {} }], loadViews: async () => {}, refreshCounts: async () => {} });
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

const tap = tapped => { taps.push({ folder: 'INBOX', ...tapped }); emit('mobile.notification.open', null); };

it('stays in the open view when it holds the message too', async () => {
  const second = mail.getState().accounts[1].id;
  await useViewStore.getState().openView('w', { folder: null });
  tap({ accountId: second, uid: 8 });
  await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 8, _accountId: second }));
  expect(useViewStore.getState().activeViewId).toBe('w');
});

it('goes to the view the notification was raised for', async () => {
  const [first, second] = mail.getState().accounts;
  useViewStore.getState().closeView();
  await mail.getState().activateAccount(first.id, 'INBOX');
  tap({ accountId: second.id, uid: 8, viewId: 'w' });
  await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 8 }));
  expect(useViewStore.getState().activeViewId).toBe('w');
});

it('opens the last of two notifications tapped in a row', async () => {
  const [first, second] = mail.getState().accounts;
  tap({ accountId: second.id, uid: 7 });
  tap({ accountId: first.id, uid: 1 });
  await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 1, _accountId: first.id }));
  await new Promise(resolve => { setTimeout(resolve, 50); });
  expect(mail.getState().selectedEmail).toMatchObject({ uid: 1, _accountId: first.id });
  expect(useViewStore.getState().activeViewId).toBe(null);
});

it('changes nothing for an account removed meanwhile', async () => {
  const before = mail.getState().selectedEmail;
  tap({ accountId: 'removed', uid: 7 });
  await vi.waitFor(() => expect(taps).toHaveLength(0));
  await new Promise(resolve => { setTimeout(resolve, 50); });
  expect(mail.getState().selectedEmail).toBe(before);
});

it('says so for a message deleted meanwhile, in its folder', async () => {
  const second = mail.getState().accounts[1].id;
  mail.setState({ error: null });
  tap({ accountId: second, uid: GONE });
  await vi.waitFor(() => expect(mail.getState().error).toBeTruthy());
  expect(mail.getState()).toMatchObject({ activeAccountId: second, activeMailbox: 'INBOX', selectedEmail: null });
});

it('keeps a mail being written, and onboarding, on screen', async () => {
  const first = mail.getState().accounts[0].id;
  const { result, unmount } = renderHook(() => useComposeWindows());
  await act(async () => result.current.openCompose({ initialData: { to: 'bob@x.test', subject: 'Half', body: 'written' } }));
  const before = result.current.composeWindows;
  expect(before).toHaveLength(1);
  settings.setState({ onboardingComplete: false });
  await act(async () => { tap({ accountId: first, uid: 1 }); });
  await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 1, _accountId: first }));
  expect(result.current.composeWindows).toEqual(before);
  expect(settings.getState().onboardingComplete).toBe(false);
  unmount();
});

it('opens a mail its folder leaves out because a view holds it', async () => {
  const [first, second] = mail.getState().accounts;
  const uids = list => list.map(e => e.uid);
  await mail.getState().activateAccount(first.id, 'INBOX');
  await vi.waitFor(() => expect(mail.getState().sortedEmails.length).toBeGreaterThan(0));
  const { uid } = mail.getState().sortedEmails[0];
  members = { [first.id]: { INBOX: { uids: [uid], unread: 1 } } };
  settings.setState({ hideViewMail: true, hideViewMailViews: ['v'], sidebarHidden: { views: true } });
  try {
    await vi.waitFor(() => expect(useViewHideStore.getState().keys?.has(`${first.id}|INBOX|${uid}`)).toBe(true));
    await mail.getState().activateAccount(second.id, 'INBOX');
    expect(mail.getState().selectedEmail).toBe(null);
    tap({ accountId: first.id, uid });
    await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid, _accountId: first.id }));
    expect(mail.getState()).toMatchObject({ activeAccountId: first.id, activeMailbox: 'INBOX' });
    expect(uids(mail.getState().emails)).toContain(uid);
    expect(uids(mail.getState().sortedEmails)).not.toContain(uid);
  } finally {
    members = {};
    settings.setState({ hideViewMail: false, hideViewMailViews: [], sidebarHidden: { views: false } });
    useViewHideStore.getState().clear();
  }
});

it('leaves a focus session locked, with the mail open behind it', async () => {
  const [first, second] = mail.getState().accounts;
  await mail.getState().activateAccount(second.id, 'INBOX');
  const endsAt = Date.now() + 600_000;
  useFocusStore.setState({ endsAt, scene: 'none' });
  const { unmount } = render(createElement(FocusLock));
  try {
    await act(async () => { tap({ accountId: first.id, uid: 1 }); });
    await vi.waitFor(() => expect(mail.getState().selectedEmail).toMatchObject({ uid: 1, _accountId: first.id }));
    expect(screen.getByTestId('focus-lock')).toBeTruthy();
    expect(useFocusStore.getState().endsAt).toBe(endsAt);
  } finally {
    useFocusStore.setState({ endsAt: null });
    unmount();
  }
});
