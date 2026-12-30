// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { daemonCall } from '../../mobile/transport';
import { useSettingsStore } from '../../stores/settingsStore';
import { t } from '../../i18n';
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

it('edits a rule the engine could not read without resetting its watched folders', async () => {
  const accountId = 'a1';
  const engine = window.__TAURI__.core.invoke;
  const invoke = vi.spyOn(window.__TAURI__.core, 'invoke').mockImplementation((command, args) =>
    command === 'daemon_rpc' && args.method === 'mobile.accountSettings.get' && args.params.accountId === accountId
      ? Promise.reject(new Error('busy')) : engine(command, args));
  await reload();
  invoke.mockClear();
  const quietHours = { enabled: true, start: '22:30', end: '06:00' };
  useSettingsStore.getState().setAccountQuietHours(accountId, quietHours);
  await flushSafeStorage();
  expect(invoke).toHaveBeenCalledWith('daemon_rpc', {
    method: 'mobile.accountSettings.set', params: { accountId, values: { quietHours } },
  });
});

// The store fills an unread rule with on-and-Inbox defaults, so turning it on matches them.
// The engine still gets the switch, and only the switch.
it('turns on a rule the engine could not read, sending only the switch', async () => {
  const accountId = 'a1';
  const folders = ['INBOX', 'Projects/Alpha'];
  await daemonCall('mobile.accountSettings.set', { accountId, values: { notify: false, notifyFolders: folders } });
  const engine = window.__TAURI__.core.invoke;
  const invoke = vi.spyOn(window.__TAURI__.core, 'invoke').mockImplementation((command, args) =>
    command === 'daemon_rpc' && args.method === 'mobile.accountSettings.get' && args.params.accountId === accountId
      ? Promise.reject(new Error('busy')) : engine(command, args));
  await reload();
  invoke.mockClear();
  useSettingsStore.getState().setAccountNotificationEnabled(accountId, true);
  await flushSafeStorage();
  expect(invoke).toHaveBeenCalledWith('daemon_rpc', {
    method: 'mobile.accountSettings.set', params: { accountId, values: { notify: true } },
  });
  invoke.mockRestore();
  expect(await daemonCall('mobile.accountSettings.get', { accountId })).toMatchObject({ notify: true, notifyFolders: folders });
});

it('keeps the other preference writes when the privacy flag write fails', async () => {
  await reload();
  const engine = window.__TAURI__.core.invoke;
  vi.spyOn(window.__TAURI__.core, 'invoke').mockImplementation((command, args) =>
    command === 'daemon_rpc' && args.method === 'mobile.settings.set' && 'notificationPreview' in args.params
      ? Promise.reject(new Error('refused')) : engine(command, args));
  const { notificationSettings } = useSettingsStore.getState();
  useSettingsStore.setState({ notificationSettings: { ...notificationSettings, showPreview: false, sound: 'Ping' } });
  await expect(flushSafeStorage()).rejects.toThrow('refused');
  expect(await daemonCall('mobile.prefs.get')).toMatchObject({ mailChime: 'Ping' });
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

// 2026-12-30: Off silenced the app's own chime only; a background notification still rang.
it('turns the sound of background notifications off with the sound, and shows an imported Off', async () => {
  await reload();
  useSettingsStore.getState().setNotificationSound('none');
  await flushSafeStorage();
  expect(await daemonCall('mobile.prefs.get')).toMatchObject({ mailChime: 'none', notificationSound: false });
  useSettingsStore.getState().setNotificationSound('Ping');
  await flushSafeStorage();
  expect(await daemonCall('mobile.prefs.get')).toMatchObject({ mailChime: 'Ping', notificationSound: true });
  await daemonCall('mobile.prefs.set', { notificationSound: false });
  expect((await reload()).sound).toBe('none');
});

it('says a refused permission in the app\'s language and leaves the switch off', async () => {
  await daemonCall('mobile.settings.set', { notifications: 'off' });
  await reload();
  const engine = window.__TAURI__.core.invoke;
  vi.spyOn(window.__TAURI__.core, 'invoke').mockImplementation((command, args) =>
    /notification.*permission|permission.*notification/i.test(command) ? Promise.resolve({ granted: false }) : engine(command, args));
  const said = [];
  const listen = e => said.push(e.detail);
  window.addEventListener('aria-phone-error', listen);
  useSettingsStore.getState().setNotificationEnabled(true);
  await expect(flushSafeStorage()).rejects.toThrow(t('mobile.settings.notifyDenied'));
  window.removeEventListener('aria-phone-error', listen);
  expect(said).toEqual([t('mobile.settings.notifyDenied')]);
  expect(useSettingsStore.getState().notificationSettings.enabled).toBe(false);
  expect((await daemonCall('mobile.settings.get')).notifications).toBe('off');
});
