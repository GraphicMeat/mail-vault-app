import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({ memory: {}, db: {}, reads: 0 }));
vi.mock('../../cacheManager', () => ({ getAccountCacheMailboxes: id => cache.memory[id] ?? null }));
vi.mock('../../db', () => ({
  getCachedMailboxes: async id => { cache.reads += 1; return cache.db[id] ?? null; },
  saveMailboxes: async (id, list) => { cache.db[id] = list; },
}));
const fetchAccountMailboxes = vi.hoisted(() => vi.fn());
vi.mock('../activateAccount', () => ({ fetchAccountMailboxes }));
let state;
vi.mock('../boundStore', () => ({
  useMailStore: {
    getState: () => state,
    setState: patch => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }; },
  },
}));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { loadAccountMailboxes, _resetAccountMailboxes } = await import('../accountMailboxes');
const list = [{ name: 'INBOX', path: 'INBOX' }, { name: 'Receipts', path: 'Receipts' }];

beforeEach(() => {
  vi.useFakeTimers();
  _resetAccountMailboxes();
  cache.memory = {};
  cache.db = {};
  cache.reads = 0;
  state = { accounts: [{ id: 'a' }], accountMailboxes: {} };
  useSettingsStore.setState({ sidebarFolders: 'tree' });
});
afterEach(() => { _resetAccountMailboxes(); vi.useRealTimers(); });

describe('loadAccountMailboxes when nothing is saved yet', () => {
  it('stores an explicit null, so the tree can say there are no folders yet', async () => {
    await loadAccountMailboxes('a');
    expect(state.accountMailboxes).toEqual({ a: null });
  });

  it('asks again on a timer, without anything else changing, and stores the list once it is saved', async () => {
    await loadAccountMailboxes('a');
    expect(cache.reads).toBe(1);
    cache.db.a = list;
    await vi.advanceTimersByTimeAsync(5000);
    expect(cache.reads).toBe(2);
    expect(state.accountMailboxes).toEqual({ a: list });
    await vi.advanceTimersByTimeAsync(60000);
    expect(cache.reads).toBe(2);
  });

  it('stops asking once the account tree is no longer the folder mode', async () => {
    await loadAccountMailboxes('a');
    useSettingsStore.setState({ sidebarFolders: 'shared' });
    await vi.advanceTimersByTimeAsync(60000);
    expect(cache.reads).toBe(1);
  });

  // A first launch saves each account's list some seconds in; Move and Spam there read it from here.
  it('keeps asking in All Inboxes, whatever the folder mode', async () => {
    useSettingsStore.setState({ sidebarFolders: 'shared' });
    state.unifiedInbox = true;
    await loadAccountMailboxes('a');
    cache.db.a = list;
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.accountMailboxes).toEqual({ a: list });
  });

  it('asks the server for a user who is waiting, right after a miss, and saves the answer', async () => {
    fetchAccountMailboxes.mockResolvedValue(list);
    await loadAccountMailboxes('a');
    expect(fetchAccountMailboxes).not.toHaveBeenCalled();
    await loadAccountMailboxes('a', { ask: true });
    expect(fetchAccountMailboxes).toHaveBeenCalledWith({ id: 'a' });
    expect(state.accountMailboxes).toEqual({ a: list });
    expect(cache.db.a).toEqual(list);
  });

  it('a server that cannot be reached leaves it at no folders', async () => {
    fetchAccountMailboxes.mockRejectedValue(new Error('offline'));
    await loadAccountMailboxes('a', { ask: true });
    expect(state.accountMailboxes).toEqual({ a: null });
  });
});
