// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { daemonCall } from '../../mobile/transport';
import { useSettingsStore } from '../../stores/settingsStore';
import { flushSafeStorage, hydratePhone, safeStorage } from '../storage';

// Use the shared settings store with the same storage port as vite.mobile.config.js.
vi.mock('../../stores/safeStorage', () => import('../storage'));
vi.mock('../../services/daemonClient', () => import('../../mobile/transport'));

async function reload() {
  await flushSafeStorage();
  safeStorage.removeItem('mailvault-settings');
  const { notificationSettings } = await hydratePhone();
  await useSettingsStore.persist.rehydrate();
  expect(useSettingsStore.getState().notificationSettings).toMatchObject(notificationSettings);
  return notificationSettings;
}

beforeEach(() => {
  installMockEngine();
});
afterEach(() => {
  vi.restoreAllMocks();
  delete window.__TAURI__;
  delete window.__MV_MOCK;
});

it('updates the native lock-screen privacy flag in both directions and keeps it across reloads', async () => {
  expect((await reload()).showPreview).toBe(true);
  for (const showPreview of [false, true]) {
    useSettingsStore.getState().setNotificationShowPreview(showPreview);
    await flushSafeStorage();
    expect(await daemonCall('mobile.settings.get')).toMatchObject({
      notificationPreview: showPreview, notifications: 'on', backgroundDownload: true,
    });
    expect((await reload()).showPreview).toBe(showPreview);
  }
});

it('does not expose previews again when editing the chime on a phone with previews already off', async () => {
  await daemonCall('mobile.settings.set', { notificationPreview: false });
  expect((await reload()).showPreview).toBe(false);
  useSettingsStore.getState().setNotificationSound('Ping');
  expect(await reload()).toMatchObject({ sound: 'Ping', showPreview: false });
});

it('patches just the edited account rules and preserves imported folders and other accounts', async () => {
  const accountId = 'a1';
  const folders = ['INBOX', 'Projects/Alpha'];
  await daemonCall('mobile.accountSettings.set', { accountId, values: { notify: false, notifyFolders: folders } });
  expect((await reload()).accounts.a1).toMatchObject({ enabled: false, folders });
  const invoke = vi.spyOn(window.__TAURI__.core, 'invoke');
  const quietHours = { enabled: true, start: '22:30', end: '06:00' };
  useSettingsStore.getState().setAccountQuietHours(accountId, quietHours);
  await flushSafeStorage();
  expect(invoke).toHaveBeenCalledWith('daemon_rpc', {
    method: 'mobile.accountSettings.set', params: { accountId, values: { quietHours } },
  });
  expect((await reload()).accounts.a1).toEqual({ enabled: false, folders, quietHours });
  useSettingsStore.getState().setAccountNotificationEnabled(accountId, true);
  useSettingsStore.getState().setAccountNotificationFolders(accountId, []);
  await flushSafeStorage();
  expect(await daemonCall('mobile.accountSettings.get', { accountId })).toMatchObject({
    notify: true, notifyFolders: [], quietHours,
  });
  expect((await reload()).accounts).toMatchObject({
    a1: { enabled: true, folders: [], quietHours },
    g1: { enabled: true, folders: ['INBOX'], quietHours: null },
  });
});

it('keeps priority sender additions, quiet-hours exceptions and removals in native preferences', async () => {
  const match = 'team@example.test';
  await reload();
  useSettingsStore.getState().addImportantSender(match);
  expect((await reload()).importantSenders).toEqual([{ match, throughQuietHours: true }]);
  useSettingsStore.getState().setImportantSenderThroughQuietHours(match, false);
  await flushSafeStorage();
  expect((await daemonCall('mobile.prefs.get')).importantSenders).toEqual([{ match, throughQuietHours: false }]);
  expect((await reload()).importantSenders).toEqual([{ match, throughQuietHours: false }]);
  useSettingsStore.getState().removeImportantSender(match);
  expect((await reload()).importantSenders).toEqual([]);
});
