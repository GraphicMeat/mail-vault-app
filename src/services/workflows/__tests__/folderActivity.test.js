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

const { refreshFolderActivity, _resetFolderActivity } = await import('../folderActivity');
const boxes = [{ path: 'INBOX', children: [{ path: 'INBOX/Sub', children: [] }] }, { path: 'Sent', children: [] }];

beforeEach(() => {
  _resetFolderActivity();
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

  it('asks once for the same folders of the same account within ten seconds', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    bridge.send.mockResolvedValue({ activity: { INBOX: 5 } });
    await refreshFolderActivity('a', boxes);
    await refreshFolderActivity('a', [{ path: 'Sent' }, { path: 'INBOX', children: [{ path: 'INBOX/Sub' }] }]);
    expect(bridge.send).toHaveBeenCalledTimes(1);
    await refreshFolderActivity('b', boxes);
    expect(bridge.send).toHaveBeenCalledTimes(2);
    await refreshFolderActivity('a', [...boxes, { path: 'Archive' }]);
    expect(bridge.send).toHaveBeenCalledTimes(3);
    now.mockReturnValue(1_000_000 + 10_001);
    await refreshFolderActivity('a', [...boxes, { path: 'Archive' }]);
    expect(bridge.send).toHaveBeenCalledTimes(4);
    now.mockRestore();
  });

  it('a skipped repeat does not throw away the answer still on its way', async () => {
    let release;
    bridge.send.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const first = refreshFolderActivity('a', boxes);
    await refreshFolderActivity('a', boxes);
    release({ activity: { INBOX: 5 } });
    await first;
    expect(bridge.send).toHaveBeenCalledTimes(1);
    expect(state.folderActivity).toEqual({ a: { INBOX: 5 } });
  });

  it('a failed ask is asked again at once', async () => {
    bridge.send.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ activity: { INBOX: 5 } });
    await refreshFolderActivity('a', boxes);
    await refreshFolderActivity('a', boxes);
    expect(bridge.send).toHaveBeenCalledTimes(2);
    expect(state.folderActivity).toEqual({ a: { INBOX: 5 } });
  });
});
