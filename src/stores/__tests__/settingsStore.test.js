import { describe, it, expect, vi, afterEach } from 'vitest';
import { normalizeSidebarParts } from '../../utils/sidebarLayouts';

// Mock safeStorage (localStorage substitute)
vi.mock('../safeStorage', () => {
  const store = {};
  return {
    safeStorage: {
      getItem: (key) => store[key] || null,
      setItem: (key, val) => { store[key] = val; },
      removeItem: (key) => { delete store[key]; },
    },
  };
});

const {
  useSettingsStore,
  isTrackerBlockingActive,
  refusesMailFontDownloads,
  DEFAULT_SHORTCUTS,
  _mergePersistedSettings,
  effectiveSearchMailboxConcurrency,
  normalizeSearchMailboxConcurrency,
  effectiveBackupMailboxConcurrency,
  normalizeBackupMailboxConcurrency,
  DEFAULT_AI_SETTINGS,
  migrateSettings,
} = await import('../settingsStore');
const { normalizeSidebarHidden } = await import('../../utils/sidebarCustomize');

describe('ask before loading external content', () => {
  const PREMIUM = { hasSubscription: true, status: 'active', premiumAccess: true };
  const FREE = { hasSubscription: false };
  afterEach(() => useSettingsStore.getState().resetSettings());

  it('is off by default: mail keeps loading as it always did, and a reset returns there', () => {
    useSettingsStore.setState({ holdExternalContent: true });
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().holdExternalContent).toBe(false);
  });

  it('survives a relaunch: the persisted choice wins over the default', () => {
    const merged = _mergePersistedSettings({ holdExternalContent: true }, useSettingsStore.getInitialState());
    expect(merged.holdExternalContent).toBe(true);
    expect(_mergePersistedSettings({}, useSettingsStore.getInitialState()).holdExternalContent).toBe(false);
  });

  it('is not a Premium switch: a free account can turn it on', () => {
    useSettingsStore.setState({ billingProfile: FREE, shareGrant: null, holdExternalContent: false });
    useSettingsStore.getState().setHoldExternalContent(true);
    expect(useSettingsStore.getState().holdExternalContent).toBe(true);
  });

  it('refuses a mail font download, which is a request a mail would cause', () => {
    useSettingsStore.setState({ billingProfile: FREE, shareGrant: null, trackerBlockingEnabled: true, holdExternalContent: false });
    expect(refusesMailFontDownloads()).toBe(false);
    useSettingsStore.setState({ holdExternalContent: true });
    expect(refusesMailFontDownloads()).toBe(true);
    useSettingsStore.setState({ billingProfile: PREMIUM, shareGrant: null, holdExternalContent: false });
    expect(refusesMailFontDownloads()).toBe(true);
  });
});

describe('settingsStore defaults', () => {
  it('has cacheLimitMB default of 128', () => {
    const state = useSettingsStore.getState();
    expect(state.cacheLimitMB).toBe(128);
  });

  it('setCacheLimitMB updates the value', () => {
    const store = useSettingsStore.getState();
    store.setCacheLimitMB(256);
    expect(useSettingsStore.getState().cacheLimitMB).toBe(256);

    // Reset for other tests
    store.setCacheLimitMB(128);
  });

  it('resetSettings restores cacheLimitMB to 128', () => {
    const store = useSettingsStore.getState();
    store.setCacheLimitMB(999);
    store.resetSettings();
    expect(useSettingsStore.getState().cacheLimitMB).toBe(128);
  });

  it('resetSettings restores search mailbox concurrency to 3', () => {
    useSettingsStore.setState({ searchMailboxConcurrency: 5 });
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().searchMailboxConcurrency).toBe(3);
  });
});

describe('Premium search mailbox concurrency', () => {
  it('normalizes the saved preference to 1..5 with default 3', () => {
    expect([undefined, 'x', 0, 2, 9].map(normalizeSearchMailboxConcurrency)).toEqual([3, 3, 1, 2, 5]);
    const merged = _mergePersistedSettings({ searchMailboxConcurrency: 9 }, { searchMailboxConcurrency: 3 });
    expect(merged.searchMailboxConcurrency).toBe(5);
  });

  it('preserves the saved preference through logout and restores it on login', () => {
    useSettingsStore.setState({ searchMailboxConcurrency: 5, billingProfile: { hasSubscription: true, status: 'active' } });
    expect(effectiveSearchMailboxConcurrency()).toBe(5);
    useSettingsStore.getState().clearBillingProfile();
    expect(useSettingsStore.getState().searchMailboxConcurrency).toBe(5);
    expect(effectiveSearchMailboxConcurrency()).toBe(1);
    useSettingsStore.getState().setBillingProfile({ hasSubscription: true, status: 'active' });
    expect(effectiveSearchMailboxConcurrency()).toBe(5);
  });

  it('does not let a free caller overwrite the saved premium preference', () => {
    useSettingsStore.setState({ searchMailboxConcurrency: 4, billingProfile: null });
    useSettingsStore.getState().setSearchMailboxConcurrency(2);
    expect(useSettingsStore.getState().searchMailboxConcurrency).toBe(4);
  });
});

describe('Backup mailbox concurrency', () => {
  it('normalizes persisted values to 1..5 with premium default 3', () => {
    expect([undefined, 'x', 0, 2, 9].map(normalizeBackupMailboxConcurrency)).toEqual([3, 3, 1, 2, 5]);
    const merged = _mergePersistedSettings({ backupMailboxConcurrency: 9 }, { backupMailboxConcurrency: 3 });
    expect(merged.backupMailboxConcurrency).toBe(5);
  });

  it('forces free accounts to one without discarding their premium preference', () => {
    useSettingsStore.setState({ backupMailboxConcurrency: 4, billingProfile: null });
    expect(effectiveBackupMailboxConcurrency()).toBe(1);
    useSettingsStore.getState().setBackupMailboxConcurrency(2);
    expect(useSettingsStore.getState().backupMailboxConcurrency).toBe(4);
    useSettingsStore.setState({ billingProfile: { hasSubscription: true, status: 'active' } });
    expect(effectiveBackupMailboxConcurrency()).toBe(4);
  });

  it('resetSettings restores backup mailbox concurrency to 3', () => {
    useSettingsStore.setState({ backupMailboxConcurrency: 5 });
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().backupMailboxConcurrency).toBe(3);
  });
});

describe('changeServer modal state', () => {
  it('defaults changeServerAccountId to null', () => {
    expect(useSettingsStore.getState().changeServerAccountId).toBe(null);
  });

  it('openChangeServer sets the account id', () => {
    useSettingsStore.getState().openChangeServer('acct-1');
    expect(useSettingsStore.getState().changeServerAccountId).toBe('acct-1');
  });

  it('closeChangeServer clears it back to null', () => {
    useSettingsStore.getState().openChangeServer('acct-1');
    useSettingsStore.getState().closeChangeServer();
    expect(useSettingsStore.getState().changeServerAccountId).toBe(null);
  });
});

// A link alert is a phishing warning. Keyed by bare UID it was a warning about
// whichever message happened to hold that number in the mailbox you were
// looking at — account A's UID 41 lit a red flag on account B's UID 41.
describe('linkAlerts are keyed per account + mailbox', () => {
  it('keeps two accounts sharing a UID apart', () => {
    const store = useSettingsStore.getState();
    store.setLinkAlert('acct-1-INBOX-41', 'red');
    store.setLinkAlert('acct-2-INBOX-41', 'yellow');

    const { linkAlerts } = useSettingsStore.getState();
    expect(linkAlerts['acct-1-INBOX-41']).toBe('red');
    expect(linkAlerts['acct-2-INBOX-41']).toBe('yellow');
    // The old shape must not be readable any more, under any key.
    expect(linkAlerts[41]).toBeUndefined();
  });

  it('keeps two mailboxes of one account apart', () => {
    useSettingsStore.getState().setLinkAlert('acct-1-Sent-41', 'yellow');
    const { linkAlerts } = useSettingsStore.getState();
    expect(linkAlerts['acct-1-INBOX-41']).toBe('red');
    expect(linkAlerts['acct-1-Sent-41']).toBe('yellow');
  });

  it('drops the write when the message could not be located', () => {
    const before = useSettingsStore.getState().linkAlerts;
    useSettingsStore.getState().setLinkAlert(null, 'red');
    // Same object: no entry, and no key called "null" either.
    expect(useSettingsStore.getState().linkAlerts).toBe(before);
  });
});

describe('persist migration v3 → v4', () => {
  const migrate = useSettingsStore.persist.getOptions().migrate;

  it('drops UID-keyed alerts instead of carrying them into the new shape', () => {
    // A bare UID cannot be upgraded — it does not say which mailbox or account
    // it came from — so an existing map is dropped, not translated. The alerts
    // come back as each message is opened.
    const migrated = migrate({ linkAlerts: { 41: 'red', 42: 'yellow' }, cacheLimitMB: 256 }, 3);
    expect(migrated.linkAlerts).toEqual({});
    expect(migrated.cacheLimitMB).toBe(256);
  });

  it('leaves an already-migrated map alone', () => {
    const persisted = { linkAlerts: { 'acct-1-INBOX-41': 'red' } };
    // v7 (AI provider layer) also backfills below version 7 regardless of
    // this fixture's other fields — every pre-v7 install lacks aiSettings
    // outright, so it is not conditional the way v5/v6's sibling-field
    // guards are. linkAlerts itself is still untouched by that step.
    expect(migrate(persisted, 4)).toEqual({
      linkAlerts: { 'acct-1-INBOX-41': 'red' },
      aiSettings: DEFAULT_AI_SETTINGS,
      dismissedQuickReplyThreads: {},
      // v11: every pre-v11 install is an update, offered the index rebuild.
      searchIndexReindexOffer: true,
      // v12: no window 0 saved, so the download mode is Keep Recent.
      fetchMode: 'keepRecent',
      // v19: an existing install keeps today's full settings (Advanced).
      settingsAdvanced: true,
      // v20: and the sidebar it had.
      sidebarFolders: 'shared',
      sidebarDensity: 'comfortable',
      sidebarFooter: true,
      sidebarHidden: normalizeSidebarHidden(null),
      // v21: and no daily tips.
      tipMessages: false,
      // v23: and the sidebar light alone as its account marks.
      accountRowMarks: { tint: false, bar: false, sidebar: true },
    });
  });
});

describe('send-as address', () => {
  it('defaults to empty and round-trips per account', () => {
    const store = useSettingsStore.getState();
    expect(store.getSendAsAddress('acct-1')).toBe('');

    store.setSendAsAddress('acct-1', '  DEF@fastmail.fm  ');
    expect(useSettingsStore.getState().getSendAsAddress('acct-1')).toBe('DEF@fastmail.fm');
    // Scoped per account — a second account is untouched.
    expect(useSettingsStore.getState().getSendAsAddress('acct-2')).toBe('');

    useSettingsStore.getState().setSendAsAddress('acct-1', '');
    expect(useSettingsStore.getState().getSendAsAddress('acct-1')).toBe('');
  });
});

describe('lastComposeIdentity', () => {
  it('defaults to null', () => {
    expect(useSettingsStore.getState().lastComposeIdentity).toBeNull();
  });

  it('setLastComposeIdentity records the sending account and address', () => {
    useSettingsStore.getState().setLastComposeIdentity('acc-1', 'alias@x.com');
    expect(useSettingsStore.getState().lastComposeIdentity).toEqual({
      accountId: 'acc-1',
      address: 'alias@x.com',
    });
  });

  it('resetSettings clears it', () => {
    useSettingsStore.getState().setLastComposeIdentity('acc-1', 'alias@x.com');
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().lastComposeIdentity).toBeNull();
  });
});

describe('spellcheckEnabled', () => {
  it('defaults to on — the toggle takes it away, it does not grant it', () => {
    expect(useSettingsStore.getState().spellcheckEnabled).toBe(true);
  });

  it('setSpellcheckEnabled stores a boolean, whatever it was handed', () => {
    useSettingsStore.getState().setSpellcheckEnabled(false);
    expect(useSettingsStore.getState().spellcheckEnabled).toBe(false);

    // The toolbar hands it `!spellcheckEnabled`, but a truthy non-boolean must
    // not reach `spellCheck={...}` — React would render the string.
    useSettingsStore.getState().setSpellcheckEnabled('yes');
    expect(useSettingsStore.getState().spellcheckEnabled).toBe(true);
  });

  it('resetSettings restores it to on', () => {
    useSettingsStore.getState().setSpellcheckEnabled(false);
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().spellcheckEnabled).toBe(true);
  });
});

describe('tracker blocking is premium', () => {
  const PREMIUM = { hasSubscription: true, status: 'active', premiumAccess: true };
  const FREE = { hasSubscription: false };

  it('defaults the flag on so a new subscriber is protected without hunting for a switch', () => {
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().trackerBlockingEnabled).toBe(true);
  });

  it('is NOT active for a free profile, however the flag reads', () => {
    useSettingsStore.setState({ billingProfile: FREE, trackerBlockingEnabled: true, shareGrant: null });
    // The flag alone is what a lapsed subscription leaves behind. Reading it
    // directly would render the "blocked" glyph over a beacon that fired.
    expect(useSettingsStore.getState().trackerBlockingEnabled).toBe(true);
    expect(isTrackerBlockingActive(useSettingsStore.getState())).toBe(false);
  });

  it('is active only when a live subscription and the switch agree', () => {
    useSettingsStore.setState({ billingProfile: PREMIUM, trackerBlockingEnabled: true, shareGrant: null });
    expect(isTrackerBlockingActive(useSettingsStore.getState())).toBe(true);

    useSettingsStore.setState({ trackerBlockingEnabled: false });
    expect(isTrackerBlockingActive(useSettingsStore.getState())).toBe(false);
  });

  it('refuses the setter without premium, and honours it with', () => {
    useSettingsStore.setState({ billingProfile: FREE, trackerBlockingEnabled: false, shareGrant: null });
    useSettingsStore.getState().setTrackerBlockingEnabled(true);
    expect(useSettingsStore.getState().trackerBlockingEnabled).toBe(false);

    // Negative control: the setter does work — it is the gate that refused.
    useSettingsStore.setState({ billingProfile: PREMIUM });
    useSettingsStore.getState().setTrackerBlockingEnabled(true);
    expect(useSettingsStore.getState().trackerBlockingEnabled).toBe(true);
  });

  it('stores a tracker verdict per scoped key, and drops one with no key', () => {
    useSettingsStore.setState({ trackerAlerts: {} });
    const info = { count: 2, vendors: ['MailChimp'] };
    useSettingsStore.getState().setTrackerAlert('acct-1-INBOX-41', info);
    useSettingsStore.getState().setTrackerAlert(null, info);
    expect(useSettingsStore.getState().trackerAlerts).toEqual({ 'acct-1-INBOX-41': info });
  });
});

describe('threadMode', () => {
  it('defaults to expandable', () => {
    expect(useSettingsStore.getState().threadMode).toBe('expandable');
  });

  it('setThreadMode writes the value', () => {
    useSettingsStore.getState().setThreadMode('flat');
    expect(useSettingsStore.getState().threadMode).toBe('flat');
    useSettingsStore.getState().setThreadMode('expandable');
  });

  it('resetSettings restores expandable', () => {
    useSettingsStore.getState().setThreadMode('grouped');
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().threadMode).toBe('expandable');
  });
});

describe('emailRowHighlight', () => {
  it('defaults to following the pointer', () => {
    expect(useSettingsStore.getState().emailRowHighlight).toBe('hover');
  });

  it('setEmailRowHighlight writes the value', () => {
    useSettingsStore.getState().setEmailRowHighlight('selection');
    expect(useSettingsStore.getState().emailRowHighlight).toBe('selection');
    useSettingsStore.getState().setEmailRowHighlight('hover');
  });

  it('resetSettings restores pointer highlighting', () => {
    useSettingsStore.getState().setEmailRowHighlight('selection');
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().emailRowHighlight).toBe('hover');
  });
});

describe('afterDeleteSelect', () => {
  it('defaults to selecting nothing', () => {
    expect(useSettingsStore.getState().afterDeleteSelect).toBe('none');
  });

  it('setAfterDeleteSelect writes the value', () => {
    useSettingsStore.getState().setAfterDeleteSelect('next');
    expect(useSettingsStore.getState().afterDeleteSelect).toBe('next');
  });

  it('same-account is off by default, set by its setter and reset with the rest', () => {
    expect(useSettingsStore.getState().afterDeleteSameAccount).toBe(false);
    useSettingsStore.getState().setAfterDeleteSameAccount(true);
    expect(useSettingsStore.getState().afterDeleteSameAccount).toBe(true);
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().afterDeleteSameAccount).toBe(false);
  });

  it('resetSettings restores none', () => {
    useSettingsStore.getState().setAfterDeleteSelect('next');
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().afterDeleteSelect).toBe('none');
  });
});

describe('updateTrack', () => {
  it('is unset by default so the build picks its own feed', () => {
    expect(useSettingsStore.getState().updateTrack).toBeNull();
  });

  it('setUpdateTrack writes the value', () => {
    useSettingsStore.getState().setUpdateTrack('nightly');
    expect(useSettingsStore.getState().updateTrack).toBe('nightly');
  });

  it('resetSettings restores the unset default', () => {
    useSettingsStore.getState().setUpdateTrack('nightly');
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().updateTrack).toBeNull();
  });
});

describe('autoDownloadAttachments', () => {
  it('is off by default', () => {
    expect(useSettingsStore.getState().autoDownloadAttachments).toBe(false);
  });

  it('setAutoDownloadAttachments turns it on', () => {
    useSettingsStore.getState().setAutoDownloadAttachments(true);
    expect(useSettingsStore.getState().autoDownloadAttachments).toBe(true);
    useSettingsStore.getState().setAutoDownloadAttachments(false);
  });
});

// persist's `merge` option, exercised directly: a persisted install that
// predates a new shortcut binding must gain it rather than render "—" for
// ever, while a binding the user did customise must survive the merge.
describe('_mergePersistedSettings (persist merge for keyboardShortcuts)', () => {
  it('backfills a shortcut missing from the persisted map while keeping a customised one', () => {
    const current = { keyboardShortcuts: { ...DEFAULT_SHORTCUTS } };
    const persisted = {
      keyboardShortcuts: (() => {
        const { toggleStar, ...rest } = DEFAULT_SHORTCUTS;
        return { ...rest, archive: 'y' };
      })(),
    };

    const merged = _mergePersistedSettings(persisted, current);

    expect(merged.keyboardShortcuts.toggleStar).toBe('s');
    expect(merged.keyboardShortcuts.archive).toBe('y');
  });

  // Snooze's B arrived after installs that may already use B for something
  // else: the new default must not take it from them.
  it('leaves a new default unbound when a customised shortcut already uses its key', () => {
    const { snooze, ...rest } = DEFAULT_SHORTCUTS;
    const persisted = { keyboardShortcuts: { ...rest, archive: 'b' } };

    const merged = _mergePersistedSettings(persisted, { keyboardShortcuts: { ...DEFAULT_SHORTCUTS } });

    expect(snooze).toBe('b');
    expect(merged.keyboardShortcuts.archive).toBe('b');
    expect(merged.keyboardShortcuts.snooze).toBe('');
    expect(_mergePersistedSettings({ keyboardShortcuts: rest }, { keyboardShortcuts: { ...DEFAULT_SHORTCUTS } })
      .keyboardShortcuts.snooze).toBe('b');
  });

  it('keeps a shortcut the user explicitly cleared (empty string) rather than backfilling it', () => {
    const current = { keyboardShortcuts: { ...DEFAULT_SHORTCUTS } };
    const persisted = { keyboardShortcuts: { ...DEFAULT_SHORTCUTS, archive: '' } };

    const merged = _mergePersistedSettings(persisted, current);

    expect(merged.keyboardShortcuts.archive).toBe('');
  });

  it('falls back to the defaults whole when nothing has been persisted yet', () => {
    const current = { keyboardShortcuts: { ...DEFAULT_SHORTCUTS } };

    const merged = _mergePersistedSettings(undefined, current);

    expect(merged.keyboardShortcuts).toEqual(DEFAULT_SHORTCUTS);
  });
});

describe('emailRenderer', () => {
  it('emailRenderer defaults to web, normalizes junk, survives an old persisted blob', () => {
    const current = useSettingsStore.getState();
    expect(current.emailRenderer).toBe('web');
    expect(_mergePersistedSettings({ theme: 'dark' }, current).emailRenderer).toBe('web');
    expect(_mergePersistedSettings({ emailRenderer: 'bogus' }, current).emailRenderer).toBe('web');
    expect(_mergePersistedSettings({ emailRenderer: 'blitz' }, current).emailRenderer).toBe('blitz');
    useSettingsStore.getState().setEmailRenderer('nope');
    expect(useSettingsStore.getState().emailRenderer).toBe('web');
  });
});

describe('sidebar accounts and folders', () => {
  // A new install's sidebar (v20); settings saved before keep theirs (sidebarNewInstallDefaults.test.js).
  it('keeps the account list with folders as tabs as the default and reset layout', () => {
    expect(useSettingsStore.getState()).toMatchObject({ sidebarAccounts: 'list', sidebarFolders: 'tabs' });
    useSettingsStore.getState().setSidebarAccounts('switcher');
    useSettingsStore.getState().setSidebarFolders('separate');
    expect(useSettingsStore.getState()).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState()).toMatchObject({ sidebarAccounts: 'list', sidebarFolders: 'tabs' });
  });

  it('sets each part on its own, apart from folder style, and ignores unknown values', () => {
    useSettingsStore.getState().setSidebarStyle('tagcloud');
    for (const folders of ['shared', 'separate', 'nested']) {
      useSettingsStore.getState().setSidebarFolders(folders);
      expect(useSettingsStore.getState()).toMatchObject({ sidebarAccounts: 'list', sidebarFolders: folders, sidebarStyle: 'tagcloud' });
    }
    useSettingsStore.getState().setSidebarFolders('unknown');
    expect(useSettingsStore.getState().sidebarFolders).toBe('nested');
    useSettingsStore.getState().setSidebarAccounts('unknown');
    expect(useSettingsStore.getState().sidebarAccounts).toBe('list');
    useSettingsStore.getState().resetSettings();
  });

  it('keeps folders under the account for when the account list returns, and refuses them while the switcher is picked', () => {
    useSettingsStore.getState().setSidebarFolders('nested');
    useSettingsStore.getState().setSidebarAccounts('switcher');
    expect(normalizeSidebarParts('switcher', useSettingsStore.getState().sidebarFolders).sidebarFolders).toBe('separate');
    useSettingsStore.getState().setSidebarAccounts('list');
    expect(useSettingsStore.getState()).toMatchObject({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
    useSettingsStore.getState().setSidebarAccounts('switcher');
    useSettingsStore.getState().setSidebarFolders('separate');
    useSettingsStore.getState().setSidebarFolders('nested');
    expect(useSettingsStore.getState().sidebarFolders).toBe('separate');
    useSettingsStore.getState().resetSettings();
  });

  it('writes both parts to the persisted settings', async () => {
    const { safeStorage } = await import('../safeStorage');
    useSettingsStore.getState().setSidebarAccounts('switcher');
    useSettingsStore.getState().setSidebarFolders('shared');
    const persisted = JSON.parse(safeStorage.getItem('mailvault-settings'));
    expect(persisted.state).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
    useSettingsStore.getState().resetSettings();
  });

  it('restores an old single layout as the same sidebar and drops the old key', () => {
    const current = useSettingsStore.getState();
    for (const [layout, sidebarAccounts, sidebarFolders] of [['stacked', 'list', 'shared'], ['split', 'list', 'separate'],
      ['switcher', 'switcher', 'separate'], ['nested', 'list', 'nested'], ['obsolete', 'list', 'shared']]) {
      const merged = _mergePersistedSettings({ sidebarLayout: layout }, current);
      expect(merged).toMatchObject({ sidebarAccounts, sidebarFolders });
      expect('sidebarLayout' in merged).toBe(false);
    }
    expect(_mergePersistedSettings({}, current)).toMatchObject({ sidebarAccounts: 'list', sidebarFolders: 'tabs' });
    expect(_mergePersistedSettings({ sidebarLayout: 'split', sidebarAccounts: 'switcher', sidebarFolders: 'shared' }, current))
      .toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
    expect(_mergePersistedSettings({ sidebarAccounts: 'switcher', sidebarFolders: 'nested' }, current))
      .toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
  });
});

describe('sidebar density persistence', () => {
  it('saves comfortable density, restores it on hydration, and resets to compact', async () => {
    const { safeStorage } = await import('../safeStorage');
    useSettingsStore.getState().setSidebarDensity('comfortable');
    const persisted = JSON.parse(safeStorage.getItem('mailvault-settings'));
    expect(persisted.state.sidebarDensity).toBe('comfortable');
    const current = useSettingsStore.getInitialState();
    expect(_mergePersistedSettings(persisted.state, current).sidebarDensity).toBe('comfortable');
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().sidebarDensity).toBe('compact');
  });

  it('uses comfortable spacing for old settings and invalid saved choices', () => {
    const current = useSettingsStore.getInitialState();
    expect(_mergePersistedSettings(migrateSettings({}, 19), current).sidebarDensity).toBe('comfortable');
    expect(_mergePersistedSettings({ sidebarDensity: 'invalid' }, current).sidebarDensity).toBe('comfortable');
    useSettingsStore.getState().setSidebarDensity('invalid');
    expect(useSettingsStore.getState().sidebarDensity).toBe('comfortable');
  });
});

describe('message list density persistence', () => {
  it('saves compact rows, restores them on hydration, and resets to comfortable', async () => {
    const { safeStorage } = await import('../safeStorage');
    useSettingsStore.getState().setListDensity('compact');
    const persisted = JSON.parse(safeStorage.getItem('mailvault-settings'));
    expect(persisted.state.listDensity).toBe('compact');
    const current = useSettingsStore.getInitialState();
    expect(_mergePersistedSettings(persisted.state, current).listDensity).toBe('compact');
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().listDensity).toBe('comfortable');
  });

  // Every install before the setting keeps the rows it had.
  it('is comfortable by default, for old settings and invalid saved choices, and apart from the sidebar\'s', () => {
    const current = useSettingsStore.getInitialState();
    expect(current.listDensity).toBe('comfortable');
    expect(_mergePersistedSettings({}, current).listDensity).toBe('comfortable');
    expect(_mergePersistedSettings({ listDensity: 'invalid' }, current).listDensity).toBe('comfortable');
    expect(_mergePersistedSettings({ sidebarDensity: 'compact' }, current).listDensity).toBe('comfortable');
    useSettingsStore.getState().setListDensity('invalid');
    expect(useSettingsStore.getState().listDensity).toBe('comfortable');
    useSettingsStore.getState().setSidebarDensity('comfortable');
    useSettingsStore.getState().setListDensity('compact');
    expect(useSettingsStore.getState().sidebarDensity).toBe('comfortable');
    useSettingsStore.getState().resetSettings();
  });

  it('travels with the other layout settings in a transfer file', async () => {
    const { GLOBAL_SETTINGS_ALLOWLIST } = await import('../../services/transfer/settingsTransfer');
    expect(GLOBAL_SETTINGS_ALLOWLIST).toContain('listDensity');
  });
});

describe('backup status placement persistence', () => {
  it.each(['avatar', 'row', 'hidden'])('persists and restores %s without changing sidebar layout or density', async placement => {
    const { safeStorage } = await import('../safeStorage');
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'shared', sidebarDensity: 'compact' });
    useSettingsStore.getState().setSidebarBackupStatusLocation(placement);
    const restored = _mergePersistedSettings(JSON.parse(safeStorage.getItem('mailvault-settings')).state, useSettingsStore.getInitialState());
    expect(restored.sidebarBackupStatusLocation).toBe(placement);
    expect(restored).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
    expect(restored.sidebarDensity).toBe('compact');
    useSettingsStore.getState().resetSettings();
  });

  it('restores a hidden indicator without changing backup configuration and resets its placement', async () => {
    const { safeStorage } = await import('../safeStorage');
    useSettingsStore.setState({ backupGlobalEnabled: true });
    useSettingsStore.getState().setSidebarBackupStatusLocation('hidden');
    const persisted = JSON.parse(safeStorage.getItem('mailvault-settings'));
    const restored = _mergePersistedSettings(persisted.state, useSettingsStore.getInitialState());
    expect(restored.sidebarBackupStatusLocation).toBe('hidden');
    expect(restored.backupGlobalEnabled).toBe(true);
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().sidebarBackupStatusLocation).toBe('avatar');
  });

  it('defaults missing or invalid placement to the avatar', () => {
    const current = useSettingsStore.getInitialState();
    expect(_mergePersistedSettings({}, current).sidebarBackupStatusLocation).toBe('avatar');
    expect(_mergePersistedSettings({ sidebarBackupStatusLocation: 'obsolete' }, current).sidebarBackupStatusLocation).toBe('avatar');
    useSettingsStore.getState().setSidebarBackupStatusLocation('obsolete');
    expect(useSettingsStore.getState().sidebarBackupStatusLocation).toBe('avatar');
  });
});

describe('recent searches', () => {
  it('keeps operators intact and dedupes case-insensitively on the trimmed query', () => {
    useSettingsStore.setState({ searchHistory: [], searchHistoryLimit: 20 });
    const { addSearchToHistory } = useSettingsStore.getState();
    addSearchToHistory('from:x has:attachment');
    addSearchToHistory('invoice');
    addSearchToHistory('  FROM:x Has:Attachment  ');
    expect(useSettingsStore.getState().searchHistory).toEqual(['FROM:x Has:Attachment', 'invoice']);
  });
  it('starts unfolded and folds on toggle', () => {
    useSettingsStore.setState({ recentSearchesCollapsed: false });
    expect(useSettingsStore.getState().recentSearchesCollapsed).toBe(false);
    useSettingsStore.getState().toggleRecentSearches();
    expect(useSettingsStore.getState().recentSearchesCollapsed).toBe(true);
    useSettingsStore.getState().toggleRecentSearches();
    expect(useSettingsStore.getState().recentSearchesCollapsed).toBe(false);
  });
});

describe('search operators hint', () => {
  it('starts unseen and stays seen once marked', () => {
    expect(useSettingsStore.getState().searchOperatorsHintSeen).toBe(false);
    useSettingsStore.getState().markSearchOperatorsHintSeen();
    expect(useSettingsStore.getState().searchOperatorsHintSeen).toBe(true);
  });
});

// Settings saved by an older build are migrated; a new install has none, so
// `migrate` never runs for it. That is what tells an update from a first run:
// only an update is offered the search index rebuild.
describe('search index reindex offer', () => {
  it('is raised for settings saved by a build before v11', async () => {
    const { migrateSettings } = await import('../settingsStore');
    expect(migrateSettings({ searchIndexEnabled: true }, 10).searchIndexReindexOffer).toBe(true);
    expect(migrateSettings({ searchIndexEnabled: true }, 3).searchIndexReindexOffer).toBe(true);
  });

  it('is never raised by a new install or once answered', async () => {
    const { migrateSettings } = await import('../settingsStore');
    expect(useSettingsStore.getState().searchIndexReindexOffer).toBe(false);
    expect(migrateSettings({ searchIndexReindexOffer: false }, 13).searchIndexReindexOffer).toBe(false);
    // A seeded profile (e2e harness, website demo) says so explicitly.
    expect(migrateSettings({ onboardingComplete: true, searchIndexReindexOffer: false }, 4).searchIndexReindexOffer).toBe(false);
  });

  // The v11 rebuild left the list's archived rows (the vault registry's
  // stored parses) without the sender-auth headers, so the list drew no BIMI
  // logo for them. A rebuild now refreshes both, and whoever answered the v11
  // offer is asked once more.
  it('is raised again for settings saved at v11 or v12, answered or not', async () => {
    const { migrateSettings } = await import('../settingsStore');
    for (const version of [11, 12]) {
      expect(migrateSettings({ searchIndexReindexOffer: false }, version).searchIndexReindexOffer).toBe(true);
      expect(migrateSettings({}, version).searchIndexReindexOffer).toBe(true);
    }
  });
});

describe('folder icon colours persistence', () => {
  it('defaults to colourful with no custom colours', () => {
    const st = useSettingsStore.getInitialState();
    expect(st.folderIconStyle).toBe('colorful');
    expect(st.folderIconColors).toEqual({});
  });

  it('saves, restores on hydration, resets', async () => {
    const { safeStorage } = await import('../safeStorage');
    const s = useSettingsStore.getState();
    s.setFolderIconStyle('theme');
    s.setFolderIconColor('a1', 'INBOX', '#AABBCC');
    const persisted = JSON.parse(safeStorage.getItem('mailvault-settings'));
    expect(persisted.state.folderIconStyle).toBe('theme');
    const merged = _mergePersistedSettings(persisted.state, useSettingsStore.getInitialState());
    expect(merged.folderIconStyle).toBe('theme');
    expect(Object.values(merged.folderIconColors)).toEqual(['#aabbcc']);
    useSettingsStore.getState().setFolderIconColor('a1', 'INBOX', null);
    expect(useSettingsStore.getState().folderIconColors).toEqual({});
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().folderIconStyle).toBe('colorful');
  });

  it('rejects invalid values', () => {
    const cur = useSettingsStore.getInitialState();
    expect(_mergePersistedSettings({ folderIconStyle: 'x', folderIconColors: { k: 'red' } }, cur))
      .toMatchObject({ folderIconStyle: 'colorful', folderIconColors: {} });
    useSettingsStore.getState().setFolderIconColor('a1', 'INBOX', 'red');
    expect(useSettingsStore.getState().folderIconColors).toEqual({});
  });

  it('travels in a transfer file', async () => {
    const { GLOBAL_SETTINGS_ALLOWLIST } = await import('../../services/transfer/settingsTransfer');
    expect(GLOBAL_SETTINGS_ALLOWLIST).toContain('folderIconStyle');
  });
});
