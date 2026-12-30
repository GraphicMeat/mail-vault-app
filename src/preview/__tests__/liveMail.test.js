// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSettingsStore as settings } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { useSnoozeStore } from '../../stores/snoozeStore';
import { connectPhone } from '../workspace';

// The engine listens for new mail on the accounts it is told are on screen. It only ever heard of
// the first one: mail for any other came with a refresh by hand, All Inboxes included.
let states;
const refreshed = [];
beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  states = [];
  window.__TAURI__.core.invoke = async (command, args) => {
    if (args?.method === 'mobile.app.state') states.push(args.params);
    if (args?.method === 'mobile.sync.refresh') refreshed.push(args.params);
    if (args?.method === 'mobile.messages.page') return { rows: [], total: 0, nextCursor: null, synced: true };
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});
beforeEach(() => { states.length = 0; });

const ids = () => mail.getState().accounts.map((a) => a.id);

it('names the account that is opened', async () => {
  const [, second] = ids();
  await mail.getState().activateAccount(second, 'INBOX');
  expect(states).toEqual([{ foreground: true, accountId: second }]);
});

it('names every account All Inboxes shows', async () => {
  await mail.getState().setUnifiedInbox(true);
  expect(states).toEqual([{ foreground: true, accountId: ids()[0], shownAccountIds: ids() }]);
});

it('says nothing when the list is only read again', async () => {
  await mail.getState().loadEmails();
  expect(states).toEqual([]);
});

it('names what is on screen as the app comes back, whoever reports it', async () => {
  const [, second] = ids();
  await mail.getState().activateAccount(second, 'INBOX');
  states.length = 0;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(states).toEqual([{ foreground: true, accountId: second, resumed: true }]));
  await phone.getState().appState();
  expect(states.at(-1)).toEqual({ foreground: true, accountId: second });
});

// Refresh asked every account for the open account's folder path: a hidden account synced on, and
// an account that names the folder otherwise was asked for one it lacks, which failed the refresh.
it('refreshes the folders on screen, each by its own name, and no hidden account', async () => {
  const [first, second, ...others] = ids();
  settings.setState({ hiddenAccounts: Object.fromEntries(others.map(id => [id, true])) });
  mail.setState(s => ({ accountMailboxes: { ...s.accountMailboxes,
    [first]: [{ path: 'Sent', name: 'Sent', specialUse: '\\Sent' }], [second]: [{ path: 'Gesendet', name: 'Gesendet', specialUse: '\\Sent' }] } }));
  await mail.getState().setUnifiedInbox(true);
  await mail.getState().switchUnifiedFolder('Sent');
  refreshed.length = 0;
  await mail.getState().refreshAllAccounts();
  expect(refreshed).toEqual([{ accountId: first, folder: 'Sent' }, { accountId: second, folder: 'Gesendet' }]);

  settings.setState({ hiddenAccounts: Object.fromEntries([second, ...others].map(id => [id, true])) });
  await mail.getState().setUnifiedInbox(true);
  refreshed.length = 0;
  await mail.getState().refreshAllAccounts();
  expect(refreshed.map(p => p.accountId)).toEqual([first]);
  settings.setState({ hiddenAccounts: {} });
});

// Settings > Behavior > Auto-refresh interval did nothing: the timer that reads it is the
// desktop's scheduler, which the phone does not run.
it('refreshes as often as the auto-refresh interval says, and never while hidden or off', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  try {
    refreshed.length = 0;
    settings.getState().setRefreshInterval(0);
    settings.getState().setRefreshInterval(5);
    vi.advanceTimersByTime(4 * 60_000);
    expect(refreshed).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(refreshed.length).toBeGreaterThan(0);
    refreshed.length = 0;
    hidden.mockReturnValue(true);
    vi.advanceTimersByTime(5 * 60_000);
    expect(refreshed).toEqual([]);
    hidden.mockReturnValue(false);
    settings.getState().setRefreshInterval(0);
    vi.advanceTimersByTime(60 * 60_000);
    expect(refreshed).toEqual([]);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

// A view finds mail in every folder of every account, and only the folder listed under it was ever
// asked for: mail read on the desktop stayed unread in the view on the phone.
it('asks every shown account while a view is open: as it opens, on refresh and on return', async () => {
  const [first, second, ...others] = ids();
  settings.setState({ hiddenAccounts: Object.fromEntries(others.map(id => [id, true])) });
  await mail.getState().activateAccount(second, 'INBOX');
  const both = [{ accountId: first, folder: 'INBOX' }, { accountId: second, folder: 'INBOX' }];
  refreshed.length = 0;
  useViewStore.setState({ activeViewId: 'v1' });
  expect(refreshed).toEqual(both);
  refreshed.length = 0;
  await mail.getState().refreshAllAccounts();
  expect(refreshed).toEqual(both);
  refreshed.length = 0;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(refreshed).toEqual(both));
  useViewStore.setState({ activeViewId: null });
  settings.setState({ hiddenAccounts: {} });
});

// The rows were read once, at launch: a message back from snooze kept its old wake time in the
// list, and one snoozed in place stayed hidden, until the app was started again.
it('shows a message again when its snooze ends, and reads the snoozes again on coming back', async () => {
  const row = { id: 'snz_1', accountId: ids()[0], fromMailbox: 'INBOX', snoozedMailbox: '', messageId: '<m@x>', wakeAt: 1, state: 'snoozed' };
  useSnoozeStore.setState({ rows: [row] });
  refreshed.length = 0;
  window.__MV_MOCK.emit('mobile.snooze.woken', { id: 'snz_1', accountId: ids()[0] });
  expect(useSnoozeStore.getState().rows).toEqual([]);
  expect(refreshed.length).toBeGreaterThan(0);

  useSnoozeStore.setState({ rows: [row] });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(useSnoozeStore.getState().rows).toEqual([]));
});
