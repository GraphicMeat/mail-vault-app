// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSettingsStore as settings } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { connectPhone } from '../workspace';

vi.mock('../../services/transport', () => import('../transport'));
vi.mock('../../services/daemonClient', () => import('../transport'));

// The badges of All Inboxes, groups and accounts read the settings store. Only a list of one
// account wrote it (updateSortedEmails), so a phone that opens on All Inboxes showed none.
const unseen = {};
beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (args?.method === 'mobile.folders.list') return { folders: [{ path: 'INBOX', name: 'Inbox', unseen: unseen[args.params.accountId] ?? 0, total: 9 }] };
    if (args?.method === 'mobile.messages.page') return { rows: [], total: 0, nextCursor: null, synced: true };
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
});

it('counts every account as the phone opens on All Inboxes, and again with each read of the list', async () => {
  const { accounts } = await window.__TAURI__.core.invoke('daemon_rpc', { method: 'mobile.accounts.list', params: {} });
  const [a, b] = accounts.map((x) => x.id);
  Object.assign(unseen, { [a]: 3, [b]: 5 });
  await connectPhone();
  expect(mail.getState().unifiedInbox).toBe(true);
  await vi.waitFor(() => expect(settings.getState().unreadPerAccount).toMatchObject({ [a]: 3, [b]: 5 }));
  unseen[b] = 4;
  await mail.getState().loadEmails();
  await vi.waitFor(() => expect(settings.getState().unreadPerAccount[b]).toBe(4));
});
