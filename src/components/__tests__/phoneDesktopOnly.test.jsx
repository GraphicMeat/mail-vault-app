// @vitest-environment jsdom
//
// The phone runs the desktop UI, but some desktop machinery has no phone engine behind it
// (cleanup rules, classification, learning, backup, storage format, the billing code watch). On the phone each says "<Feature>
// is available in MailVault on desktop" in its place and sends no daemon call the phone cannot
// answer; on desktop each is unchanged.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../i18n/index.js';
import '../../services/workflows/bindStoreActions';

const calls = vi.hoisted(() => []);
vi.mock('../../services/transport', async (orig) => ({
  ...(await orig()),
  send: vi.fn(async (method) => { calls.push(method); return null; }),
}));
vi.mock('../../mobile/transport', async (orig) => ({
  ...(await orig()),
  daemonCall: vi.fn(async (method) => {
    calls.push(method);
    if (method === 'mobile.offline.get') return { accounts: [], network: {}, premium: true };
    return null;
  }),
}));
vi.mock('../../services/daemonClient', async (orig) => ({
  ...(await orig()),
  daemonCall: vi.fn(async (method) => { calls.push(method); return null; }),
}));
vi.mock('../../services/api', async (orig) => {
  const record = name => vi.fn(async () => { calls.push(name); return null; });
  return {
    ...(await orig()),
    signinWatchStart: record('message.signin_watch.start'),
    signinWatchStop: record('message.signin_watch.stop'),
    signinWatchStatus: record('message.signin_watch.status'),
    signinWatchClaim: record('message.signin_watch.claim'),
    lifecycleSync: vi.fn(async () => ({ rows: [] })),
    lifecycleResetTips: record('lifecycle.reset_tips'),
    lifecycleDeliverTip: record('lifecycle.deliver_tip'),
  };
});
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock('../../services/db', () => ({
  getStorageUsage: async () => null, getVaultOrphanStats: async () => null,
  getCachedMailboxes: async () => [], saveAccount: async () => {}, readOps: async () => [], opFailures: () => [],
}));
vi.mock('../../services/billingApi', async (orig) => ({ ...(await orig()), openInBrowser: vi.fn(() => Promise.resolve(true)) }));

const { SettingsPage } = await import('../SettingsPage');
const { StorageSettings } = await import('../settings/StorageSettings');
const { HelpSettings } = await import('../settings/HelpSettings');
const { DailyTipsSetting } = await import('../settings/DailyTipsSetting');
const { DownloadModeControl } = await import('../settings/DownloadModeControl');
const { PreviewTextRecognitionSetting } = await import('../settings/PreviewTextRecognitionSetting');
const { notifyFetchModeChanged } = await import('../../stores/settingsStore');
const { refreshFolderActivity } = await import('../../services/workflows/folderActivity');
const { textRecognitionAvailable } = await import('../../services/previewOcr');
const watch = await import('../../services/workflows/signinCodeWatch');
const { useMailStore } = await import('../../stores/mailStore');
const { useSettingsStore } = await import('../../stores/settingsStore');

const ACCOUNT = { id: 'a1', email: 'me@example.com' };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const notice = feature => t('settings.desktopNotice', { feature });
const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise(r => setTimeout(r, 0)); });
const phone = () => vi.stubEnv('ARIA_PHONE', 'true');
const sent = re => calls.filter(m => re.test(m));

beforeEach(async () => {
  calls.length = 0;
  await setLocale('en');
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useSettingsStore.setState({ billingProfile: { hasSubscription: true, status: 'active', premiumAccess: true }, cleanupRules: [], settingsAdvanced: true });
  useMailStore.setState({ accounts: [ACCOUNT], activeAccountId: ACCOUNT.id });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Settings pages the phone has no machinery for', () => {
  it.each([['cleanup', 'settings.tab.cleanup'], ['backup', 'settings.tab.backup'], ['portable', 'settings.tab.portable']])('%s says it is on desktop and calls nothing', async (tab, label) => {
    phone();
    render(<SettingsPage initialTab={tab} onClose={() => {}} />);
    await settle();
    expect(screen.getByText(notice(t(label)))).toBeTruthy();
    expect(sent(/^(classification|learning|cleanup|backup|portable)/)).toEqual([]);
  });

  it('cleanup is the review on desktop', async () => {
    render(<SettingsPage initialTab="cleanup" onClose={() => {}} />);
    await settle();
    expect(screen.queryByText(notice(t('settings.tab.cleanup')))).toBeNull();
    expect(sent(/^classification\./).length).toBeGreaterThan(0);
  });
});

describe('Storage on the phone', () => {
  it('offers local storage and index controls without calling the desktop daemon', async () => {
    phone();
    render(<StorageSettings accounts={[ACCOUNT]} />);
    await settle();
    expect(await screen.findByTestId('mobile-danger')).toBeTruthy();
    expect(await screen.findByTestId('download-mode')).toBeTruthy();
    expect(calls).toContain('mobile.search.status');
    expect(screen.queryByTestId('settings-auto-cleanup')).toBeNull();
    expect(sent(/^(cleanup|search_index_|storage_format_)/)).toEqual([]);
  });

  it('keeps the controls on desktop', async () => {
    render(<StorageSettings accounts={[ACCOUNT]} />);
    await settle();
    expect(screen.getByTestId('settings-auto-cleanup')).toBeTruthy();
    expect(screen.queryByText(notice(t('settings.storage.autoCleanupHeading')))).toBeNull();
    expect(sent(/^cleanup\./).length).toBeGreaterThan(0);
  });
});

describe('Lessons and daily tips', () => {
  it('the phone restarts the lessons and switches the daily tips as desktop does', async () => {
    phone();
    render(<><HelpSettings onClose={() => {}} /><DailyTipsSetting /></>);
    await settle();
    expect(screen.getAllByTestId('lesson-row').length).toBeGreaterThan(3);
    fireEvent.click(screen.getByTestId('lessons-restart'));
    fireEvent.click(screen.getByTestId('lessons-restart-yes'));
    expect(await screen.findByTestId('lessons-restart-done')).toBeTruthy();
    expect(useSettingsStore.getState()).toMatchObject({ tipMessages: true, tipsDone: false });
    expect(useSettingsStore.getState().tipsStartedAt).toBeLessThan(Date.now());
    fireEvent.click(screen.getByTestId('tips-setting-toggle'));
    expect(useSettingsStore.getState().tipMessages).toBe(false);
  });

  it('desktop keeps the lessons and the switch', async () => {
    render(<><HelpSettings onClose={() => {}} /><DailyTipsSetting /></>);
    await settle();
    expect(screen.getAllByTestId('lesson-row').length).toBeGreaterThan(0);
    expect(screen.getByTestId('tips-setting-toggle')).toBeTruthy();
  });
});

describe('image text recognition', () => {
  // The iPhone engine recognizes text with Apple Vision, as the Mac daemon does.
  it('is on for the iPhone', () => {
    phone();
    expect(textRecognitionAvailable(IPHONE)).toBe(true);
  });
  it('desktop keeps reading the platform', () => {
    expect(textRecognitionAvailable('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe(true);
  });
});

describe('the billing code watch', () => {
  const run = async () => {
    await watch.startSigninWatch({ email: ACCOUNT.email, since: 1, requestIds: ['ABCD'] });
    await watch.signinWatchStatus();
    await watch.claimSigninCode(ACCOUNT.email);
    await watch.stopSigninWatch();
  };
  it('asks the daemon nothing on the phone', async () => {
    phone();
    await run();
    expect(sent(/^message\.signin_watch\./)).toEqual([]);
  });
  it('watches on desktop', async () => {
    await run();
    expect(sent(/^message\.signin_watch\./)).toEqual([
      'message.signin_watch.start', 'message.signin_watch.status', 'message.signin_watch.claim', 'message.signin_watch.stop',
    ]);
  });
});

describe('download mode and image text settings', () => {
  it('download mode says it is on desktop on the phone', () => {
    phone();
    render(<DownloadModeControl />);
    expect(screen.getByText(notice(t('settings.storage.downloadMode')))).toBeTruthy();
    expect(screen.queryByText(t('settings.storage.modeKeepRecent'))).toBeNull();
  });
  it('download mode is the choice on desktop', () => {
    render(<DownloadModeControl />);
    expect(screen.getAllByText(t('settings.storage.modeKeepRecent')).length).toBeGreaterThan(0);
  });
  it('image text is the switch on the iPhone too', () => {
    phone();
    vi.stubGlobal('navigator', { ...navigator, userAgent: IPHONE, platform: 'iPhone' });
    render(<PreviewTextRecognitionSetting />);
    expect(screen.queryByText(notice(t('settings.behavior.previewTextRecognition')))).toBeNull();
    const toggle = screen.getByTestId('toggle-preview-text-recognition');
    expect(toggle.disabled).toBe(false);
  });
  it('image text is the switch on desktop', () => {
    render(<PreviewTextRecognitionSetting />);
    expect(screen.getByTestId('toggle-preview-text-recognition')).toBeTruthy();
  });
});

describe('background calls the phone engine has no answer for', () => {
  it('a download mode change tells no daemon on the phone', async () => {
    phone();
    await notifyFetchModeChanged();
    expect(sent(/^storage\.fetch_mode_changed$/)).toEqual([]);
  });
  it('desktop tells the daemon', async () => {
    await notifyFetchModeChanged();
    expect(sent(/^storage\.fetch_mode_changed$/)).toEqual(['storage.fetch_mode_changed']);
  });
  it('folder activity is not asked on the phone', async () => {
    phone();
    await refreshFolderActivity('p1', [{ path: 'INBOX' }]);
    expect(sent(/^folders\.activity$/)).toEqual([]);
  });
  it('desktop asks for folder activity', async () => {
    await refreshFolderActivity('d1', [{ path: 'INBOX' }]);
    expect(sent(/^folders\.activity$/)).toEqual(['folders.activity']);
  });
});

const { AccountTransfer } = await import('../settings/AccountTransfer');
describe('Settings > Devices', () => {
  const handlers = { onSetupPhone: () => {}, onExportAccounts: () => {}, onImportAccounts: () => {} };
  // The phone is the mobile app, and it brings accounts in by QR code, not by a transfer file.
  it('offers QR import and Export on the phone', () => {
    phone();
    render(<AccountTransfer page accounts={[ACCOUNT]} {...handlers} />);
    expect(screen.getByRole('button', { name: t('settings.transfer.export') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('mobile.import.entry') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('settings.transfer.import') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('settings.phoneSetup.show') })).toBeNull();
  });

  it('is a page of its own, in Regular too', async () => {
    useSettingsStore.setState({ settingsAdvanced: false });
    render(<SettingsPage initialTab="devices" onClose={() => {}} onShowSettingsCode={() => {}} onScanSettingsCode={() => {}} {...handlers} />);
    await settle();
    expect(screen.getByText(t('settings.phoneSetup.title'))).toBeTruthy();
    expect(screen.getByRole('button', { name: t('settings.copySettings.scan') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('settings.transfer.export') })).toBeTruthy();
  });

  it('offers all three on desktop', () => {
    render(<AccountTransfer page accounts={[ACCOUNT]} {...handlers} />);
    expect(screen.getByRole('button', { name: t('settings.transfer.import') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('settings.phoneSetup.show') })).toBeTruthy();
  });
});

describe('Settings > Daemon and Logs on the phone', () => {
  it('names every desktop-only feature on one page, and no other page holds only a notice', async () => {
    phone();
    render(<SettingsPage initialTab="desktop-more" onClose={() => {}} />);
    await settle();
    const page = within(screen.getByTestId('desktop-more'));
    for (const key of ['settings.tab.migration', 'settings.tab.cleanup', 'settings.tab.daemon', 'settings.storage.autoCleanupHeading', 'settings.storage.formatLabel']) expect(page.getByText(t(key))).toBeTruthy();
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    expect(nav.getByText(t('settings.desktopMore.title'))).toBeTruthy();
    for (const key of ['settings.tab.migration', 'settings.tab.cleanup']) expect(nav.queryByText(t(key))).toBeNull();
  });

  it('the helper page says it is on desktop, and the delete queue is never asked', async () => {
    phone();
    render(<SettingsPage initialTab="daemon" onClose={() => {}} />);
    await settle();
    expect(screen.getByText(notice(t('settings.tab.daemon')))).toBeTruthy();
    expect(screen.queryByText(t('settings.daemon.alwaysOn.label'))).toBeNull();
    expect(sent(/^(delete_queue|autostart)/)).toEqual([]);
  });

  it('desktop lists the pending actions', async () => {
    render(<SettingsPage initialTab="daemon" onClose={() => {}} />);
    await settle();
    expect(sent(/^delete_queue\.list$/).length).toBeGreaterThan(0);
  });

  // The phone has no save panel: the log is copied, not saved to a file.
  it('Logs offers no Export on the phone', async () => {
    phone();
    render(<SettingsPage initialTab="logs" onClose={() => {}} />);
    await settle();
    expect(screen.queryByRole('button', { name: t('common.export') })).toBeNull();
  });
});

const { BehaviorSettings } = await import('../settings/BehaviorSettings');
describe('Settings > General > Behavior on the phone', () => {
  // The phone updates through its app store, its default mail app is a system setting, and
  // compose has no window of its own to open in.
  it('opens default mail settings without offering a compose window or update track', async () => {
    phone();
    vi.stubGlobal('navigator', { ...navigator, userAgent: IPHONE, platform: 'iPhone' });
    render(<BehaviorSettings />);
    await settle();
    expect(screen.queryByText(t('settings.behavior.updateTrackTitle'))).toBeNull();
    const invoke = vi.fn().mockResolvedValue(null);
    vi.stubGlobal('__TAURI__', { core: { invoke } });
    fireEvent.click(screen.getByRole('button', { name: t('mobile.import.openSettings') }));
    await settle();
    expect(invoke).toHaveBeenCalledWith('mobile_default_mail_settings');
    expect(screen.queryByText(t('settings.behavior.composeOpen.title'))).toBeNull();
  });

  it('desktop keeps the default mail app and compose window choice', async () => {
    render(<BehaviorSettings />);
    await settle();
    expect(screen.getByText(t('settings.behavior.defaultMail.title'))).toBeTruthy();
    expect(screen.getByText(t('settings.behavior.composeOpen.title'))).toBeTruthy();
  });
});
