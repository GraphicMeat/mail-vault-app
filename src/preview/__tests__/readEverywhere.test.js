// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSearchStore as search } from '../../stores/searchStore';
import { useSettingsStore as settings } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { selectionKey } from '../../stores/slices/unifiedHelpers';
import { connectPhone, reloadAccounts } from '../workspace';
import { header } from '../transport';

// A mail opened from a search or a view turned read on the server and in its folder, and kept its
// unread dot in the list it was opened from: only the folder's rows were read again.
let engineRow;
let refuse;
beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (command === 'daemon_rpc') {
      const { method, params } = args;
      if (method === 'mobile.accounts.list') {
        const reply = await invoke(command, args);
        return { accounts: reply.accounts.filter(a => a.id === 'a1') };
      }
      if (method === 'mobile.messages.page') return { rows: [engineRow], total: 1, nextCursor: null, synced: true };
      if (method === 'mobile.actions.apply') {
        if (refuse) throw new Error('INTERNAL');
        engineRow = { ...engineRow, ...{ seen: { seen: true }, unseen: { seen: false }, flag: { flagged: true }, unflag: { flagged: false } }[params.kind] };
        return { queued: 1, skipped: [] };
      }
    }
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn(), appState: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  engineRow = { accountId: 'a1', folder: 'INBOX', uid: 1, seen: false, flagged: false, dateMs: 1000, subject: 'first' };
  await connectPhone();
});

const hit = () => search.getState().searchResults[0];
const key = () => selectionKey(hit(), mail.getState());
beforeEach(async () => {
  refuse = false;
  engineRow = { accountId: 'a1', folder: 'INBOX', uid: 1, seen: false, flagged: false, dateMs: 1000, subject: 'first' };
  await reloadAccounts('a1');
  settings.setState({ markAsReadMode: 'auto' });
  mail.setState({ unreadOnly: true, unreadKeep: new Set() });
  search.getState().showRows([header(engineRow, mail.getState().accounts[0], 'INBOX')]);
  search.setState({ searchActive: true });
});

it('turns the row it was opened from read, with the open message', async () => {
  expect(hit().flags).toEqual([]);
  await mail.getState().selectEmail(key());
  await vi.waitFor(() => expect(hit().flags).toEqual(['\\Seen']));
  expect(hit().seen).toBe(true);
  expect(mail.getState().selectedEmail.flags).toEqual(['\\Seen']);
  await vi.waitFor(() => expect(mail.getState().emails[0].flags).toEqual(['\\Seen']));
  // The Unread filter holds what was just read until the filter is set again, as on the desktop.
  expect([...mail.getState().unreadKeep ?? []]).toContain(key());
});

it('follows a star, and a change the engine refused', async () => {
  settings.setState({ markAsReadMode: 'manual' });
  await mail.getState().toggleFlagged(key());
  expect(hit()).toMatchObject({ flags: ['\\Flagged'], flagged: true });
  refuse = true;
  await mail.getState().toggleFlagged(key()).catch(() => {});
  expect(hit()).toMatchObject({ flags: ['\\Flagged'], flagged: true });
});
