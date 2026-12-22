// @vitest-environment jsdom
// The modal after a free user's manual backup says "Backup complete": in a
// round of several mailboxes that is true only after the last one.
import { it, expect, vi, beforeEach } from 'vitest';

const handlers = vi.hoisted(() => ({}));
const settings = vi.hoisted(() => ({}));
const send = vi.hoisted(() => vi.fn(async (method) => (method === 'backup.schedule.get'
  ? { revision: 1, accessIncarnation: 'inc', queue: [], lastOutcomes: [] } : {})));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name, fn) => { handlers[name] = fn; return () => {}; } }));
vi.mock('../transport', () => ({ send }));
vi.mock('../../stores/focusStore', () => ({ notify: vi.fn(async () => {}) }));
vi.mock('../../utils/buildFlags', () => ({ IS_APPSTORE_BUILD: false }));
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: { getState: () => settings },
  hasPremiumAccess: () => false,
}));
vi.mock('../../stores/mailStore', () => ({ useMailStore: { getState: () => ({ accounts: [] }) } }));

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const outcome = (accountId, n) => ({
  applied: true, at: `${accountId}-at`, status: 'success',
  intent: { accountId, runId: `r-${accountId}`, executionId: `e-${accountId}`, manual: true },
  result: { success: true, emails_backed_up: n, errors: 0 },
});
const publish = async (revision, view) => {
  handlers['backup-schedule-changed']({ payload: { revision, accessIncarnation: 'inc', active: null, queue: [], ...view } });
  await flush();
};

let stop;
let store;
beforeEach(async () => {
  vi.resetModules();
  Object.assign(settings, {
    backupNotifyOnSuccess: false, upsellBackupShown: false, shareUnlockLastShownAt: Date.now(),
    markUpsellBackupShown: vi.fn(async () => { settings.upsellBackupShown = true; }),
  });
  store = (await import('../../stores/backupStore')).useBackupStore;
  const { backupScheduler } = await import('../backupScheduler');
  stop = backupScheduler.observe({ present: true });
  await flush();
  return () => stop();
});

it('waits for the last mailbox of the round and counts them all', async () => {
  const A = outcome('a', 274); const B = outcome('b', 8);
  await publish(2, { queue: [{ accountId: 'b' }], lastOutcomes: [A] });
  expect(store.getState().backupUpsell).toBeNull();
  await publish(3, { lastOutcomes: [A, B] });
  expect(store.getState().backupUpsell).toEqual({ emailsBackedUp: 282 });
  expect(settings.markUpsellBackupShown).toHaveBeenCalledTimes(1);
});
