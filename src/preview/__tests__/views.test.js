import { expect, it, vi } from 'vitest';
import { daemonCall as rpc } from '../../mobile/transport';
import { daemonCall } from '../transport';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), DaemonError: Error }));

it('returns saved views, badge counts and edits in the workspace format', async () => {
  const view = { id: 'v', name: 'Invoices' };
  rpc.mockResolvedValueOnce({ views: [view] }).mockResolvedValueOnce({ counts: { v: 2 } })
    .mockResolvedValueOnce({ view });
  expect(await daemonCall('views.list')).toEqual([view]);
  expect(await daemonCall('views.counts')).toEqual({ v: 2 });
  expect(await daemonCall('views.save', { view })).toEqual(view);
});

it('maps paged view results to selectable messages with account and folder identity', async () => {
  const row = { accountId: 'a', uid: 3, folder: 'INBOX', dateMs: 100, fromAddress: 'x@example.org' };
  rpc.mockResolvedValueOnce({ available: true, rows: [row], cursor: [1], total: 2 })
    .mockResolvedValueOnce({ available: true, rows: [{ ...row, folder: 'Sent' }], cursor: null });
  const result = await daemonCall('views.evaluate', { viewId: 'v', accounts: [{ accountId: 'a', address: 'a@example.org' }] });
  expect(result.rows.map(r => r._mailbox)).toEqual(['INBOX', 'Sent']);
  expect(result.rows[1]).toMatchObject({ _accountId: 'a', from: { address: 'x@example.org' } });
  expect(rpc).toHaveBeenLastCalledWith('mobile.views.evaluate', { viewId: 'v', cursor: [1] });
});

it('keeps unread badges separate from totals', async () => {
  rpc.mockResolvedValueOnce({ counts: { a: 12, b: 4 }, unread: { a: 3 } });
  expect(await daemonCall('views.counts', { unread: true })).toEqual({
    a: { total: 12, unread: 3 }, b: { total: 4, unread: 0 },
  });
});

it('stops at the preview limit without requesting the next page', async () => {
  const row = { accountId: 'a', uid: 3, folder: 'INBOX', dateMs: 100 };
  rpc.mockClear().mockResolvedValueOnce({ available: true, rows: [row, row], cursor: [2], total: 7 });
  const result = await daemonCall('views.evaluate', { def: { starred: true }, limit: 1 });
  expect(result.rows).toHaveLength(1);
  expect(result.total).toBe(7);
  expect(rpc).toHaveBeenCalledTimes(1);
});
