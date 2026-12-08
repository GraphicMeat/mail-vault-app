import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../transport', () => ({ send: (...args) => bridge.send(...args) }));

let state = { accounts: [{ id: 'a' }, { id: 'b' }], folderActivity: {} };
vi.mock('../../../stores/mailStore', () => ({
  useMailStore: {
    getState: () => state,
    setState: patch => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }; },
  },
}));

const { refreshFolderActivity } = await import('../folderActivity');
const boxes = [{ path: 'INBOX', children: [{ path: 'INBOX/Sub', children: [] }] }, { path: 'Sent', children: [] }];

beforeEach(() => {
  bridge.send.mockReset();
  state = { accounts: [{ id: 'a' }, { id: 'b' }], folderActivity: {} };
});

describe('refreshFolderActivity', () => {
  it('stores activity by path', async () => {
    bridge.send.mockResolvedValue({ activity: { INBOX: 5, Sent: 9 } });
    await refreshFolderActivity('a', boxes);
    expect(bridge.send).toHaveBeenCalledWith('folders.activity', {
      accountId: 'a', mailboxes: [{ path: 'INBOX' }, { path: 'INBOX/Sub' }, { path: 'Sent' }],
    });
    expect(state.folderActivity).toEqual({ a: { INBOX: 5, Sent: 9 } });
  });

  it('null result keeps null', async () => {
    bridge.send.mockResolvedValue({ activity: null });
    await refreshFolderActivity('a', boxes);
    expect(state.folderActivity).toEqual({ a: null });
    bridge.send.mockRejectedValue(new Error('down'));
    await refreshFolderActivity('a', boxes);
    expect(state.folderActivity).toEqual({ a: null });
  });

  it('ignores stale account', async () => {
    let release;
    bridge.send.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const pending = refreshFolderActivity('a', boxes);
    state = { ...state, accounts: [{ id: 'b' }] };
    release({ activity: { INBOX: 5 } });
    await pending;
    expect(state.folderActivity).toEqual({});
  });
});
