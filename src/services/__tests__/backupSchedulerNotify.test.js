// @vitest-environment jsdom
import { it, expect, vi, beforeEach } from 'vitest';

const handlers = vi.hoisted(() => ({}));
const notify = vi.hoisted(() => vi.fn(async () => {}));
const send = vi.hoisted(() => vi.fn(async (method) => (method === 'backup.schedule.get'
  ? { revision: 1, accessIncarnation: 'inc', queue: [], lastOutcomes: [] } : {})));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name, fn) => { handlers[name] = fn; return () => {}; } }));
vi.mock('../transport', () => ({ send }));
vi.mock('../../stores/focusStore', () => ({ notify }));
vi.mock('../../utils/buildFlags', () => ({ IS_APPSTORE_BUILD: true }));
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ backupNotifyOnSuccess: true, backupNotifyOnFailure: true }) },
  hasPremiumAccess: () => true,
}));
vi.mock('../../stores/mailStore', () => ({ useMailStore: { getState: () => ({ accounts: [
  { id: 'a', email: 'a@x.test' }, { id: 'b', email: 'b@x.test' }, { id: 'c', email: 'c@x.test' },
] }) } }));

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const outcome = (accountId, n, status = 'success') => ({
  applied: true, at: `${accountId}-at`, status,
  intent: { accountId, runId: `r-${accountId}`, executionId: `e-${accountId}` },
  result: status === 'success' ? { success: true, emails_backed_up: n, errors: 0 } : { success: false, error_message: 'boom' },
});
const view = (revision, { active = null, queue = [], lastOutcomes = [] }) => ({ revision, accessIncarnation: 'inc', active, queue, lastOutcomes });

let stop;
beforeEach(async () => {
  vi.resetModules(); notify.mockClear();
  const { backupScheduler } = await import('../backupScheduler');
  stop = backupScheduler.observe({ present: true });
  await flush();
  return () => stop();
});

it('sends one success notification for a multi-mailbox round, after the last mailbox', async () => {
  const A = outcome('a', 2); const B = outcome('b', 1);
  handlers['backup-schedule-changed']({ payload: view(2, { active: { accountId: 'b', runId: 'r-b', executionId: 'e-b' }, lastOutcomes: [A] }) });
  await flush();
  expect(notify).not.toHaveBeenCalled();
  handlers['backup-schedule-changed']({ payload: view(3, { lastOutcomes: [A, B] }) });
  await flush();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith('Backup complete - 2 mailboxes', '3 new emails backed up.');
});

it('holds the notification while mailboxes are still queued', async () => {
  handlers['backup-schedule-changed']({ payload: view(2, { queue: [{ accountId: 'b' }], lastOutcomes: [outcome('a', 2)] }) });
  await flush();
  expect(notify).not.toHaveBeenCalled();
});

it('keeps the per-account title when a round backed up one mailbox', async () => {
  handlers['backup-schedule-changed']({ payload: view(2, { lastOutcomes: [outcome('a', 1)] }) });
  await flush();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith('Backup complete - a@x.test', '1 new emails backed up.');
});

it('still reports a failed mailbox on its own, right away', async () => {
  handlers['backup-schedule-changed']({ payload: view(2, { active: { accountId: 'b', runId: 'r-b', executionId: 'e-b' }, lastOutcomes: [outcome('a', 0, 'failed')] }) });
  await flush();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0][0]).toBe('Backup failed - a@x.test');
});
