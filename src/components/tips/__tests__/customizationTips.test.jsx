// @vitest-environment jsdom
//
// Daily tips 3-12: each changes one or more settings with big options, every
// option full width and drawn by the app's own preview over the person's own
// mail. One click applies; Reset puts every setting the tip touches back to a
// new install's default; "More like this" opens the exact Settings page.
// None of them is delivered yet: they render here from the registry directly.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';
import en from '../../../i18n/locales/en.json';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { usePrivacyStore } = await import('../../../stores/privacyStore');
const { setPrivacyDictionary } = await import('../../../utils/privacy/privacyDictionary');
const { buildNameDictionary } = await import('../../../utils/privacy/piiDetector');
const { activeQuickActionPreset } = await import('../../../utils/quickActionPresets');
const { TIPS, TIPS_READY, tipForRow } = await import('../../../data/tips.js');
const TipMessageViewModule = await import('../TipMessageView');
const { TipMessageView } = TipMessageViewModule;

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };

// What each tip offers, per group in order, and where "More like this" goes.
const EXPECT = {
  3: { at: { tab: 'appearance', section: 'window' }, groups: { layoutMode: ['three-column', 'two-column'] } },
  4: { at: { tab: 'appearance', section: 'reading' }, groups: { threadMode: ['grouped', 'expandable', 'flat'] } },
  5: { at: { tab: 'appearance', section: 'colors' }, groups: {
    theme: ['light', 'dark'], palette: ['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay'] } },
  6: { at: { tab: 'appearance', section: 'quick-actions' }, groups: { quickActionPreset: ['mailvault', 'gmail', 'outlook', 'thunderbird'] } },
  7: { at: { tab: 'mail-preferences', section: 'behavior' }, groups: {
    swipeLeftAction: ['archive', 'delete', 'snooze'], swipeRightAction: ['toggleRead', 'star'] } },
  8: { at: { tab: 'mail-preferences', section: 'behavior' }, groups: { markAsReadMode: ['auto', 'delay', 'manual'] } },
  9: { at: { tab: 'mail-preferences', section: 'behavior' }, groups: { sendDelay: ['0', '15', '30', '60'] } },
  10: { at: { tab: 'mail-preferences', section: 'notifications' }, groups: {
    notifications: ['on', 'off'], notificationSound: ['Glass', 'Ping', 'Pop', 'Purr', 'Tink', 'none'] } },
  11: { at: { tab: 'appearance', section: 'message-list' }, groups: {
    emailListStyle: ['compact', 'default'], listDensity: ['comfortable', 'compact'], listPreviewLines: ['0', '1', '2', '3'] } },
  12: { at: { tab: 'backup', section: 'schedule' }, groups: { backupSchedule: ['off', 'daily', 'weekly', 'hourly'] } },
};

// Each setting as the stores hold it, in the options' terms.
const READ = {
  layoutMode: () => S().layoutMode,
  threadMode: () => S().threadMode,
  theme: () => useThemeStore.getState().theme,
  palette: () => useThemeStore.getState().palette,
  quickActionPreset: () => activeQuickActionPreset(S().quickActions),
  swipeLeftAction: () => S().swipeLeftAction,
  swipeRightAction: () => S().swipeRightAction,
  markAsReadMode: () => S().markAsReadMode,
  sendDelay: () => String(S().sendDelay),
  notifications: () => (S().notificationSettings.enabled ? 'on' : 'off'),
  notificationSound: () => S().notificationSettings.sound,
  emailListStyle: () => S().emailListStyle,
  listDensity: () => S().listDensity,
  listPreviewLines: () => String(S().listPreviewLines),
  backupSchedule: () => (S().backupGlobalEnabled ? S().backupGlobalConfig.interval : 'off'),
};

// The stored fields each tip's Reset must give back as a new install has them.
const RESET_FIELDS = {
  3: ['layoutMode'], 4: ['threadMode'], 6: ['quickActions'], 7: ['swipeLeftAction', 'swipeRightAction'],
  8: ['markAsReadMode', 'markAsReadDelay'], 9: ['sendDelay', 'undoSendEnabled', 'undoSendDelay'],
  10: ['notificationSettings'], 11: ['emailListStyle', 'listDensity', 'listPreviewLines'],
  12: ['backupGlobalEnabled', 'backupGlobalConfig'],
};

const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const mail = (uid, extra = {}) => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@example.com>`,
  subject: `Subject ${uid}`, from: { name: `Sender ${uid}`, address: `s${uid}@example.com` },
  date: new Date(Date.UTC(2026, 11, 1, uid)).toISOString(), flags: ['\\Seen'],
  isArchived: false, source: 'server', ...extra,
});
const OWN = [
  mail(1, { subject: 'Lunch with Joanna Kim', from: { name: 'Joanna Kim', address: 'jk@example.com' }, snippet: 'See you at noon' }),
  mail(2, { subject: 'Invoice 114', from: { name: 'Ravi Mehta', address: 'ravi@example.com' } }),
  mail(3, { subject: 'Weekend plans', from: { name: 'Mara Lind', address: 'mara@example.com' } }),
];

function openTip(n, props = {}) {
  return render(<TipMessageView row={tipRow(n)} tip={TIPS[n - 1]} onOpenSettings={props.onOpenSettings || vi.fn()} />);
}
const groupSettings = () => [...document.querySelectorAll('[data-testid="tip-group"]')].map((g) => g.dataset.setting);
const optionsOf = (setting) => [...document.querySelectorAll(`[data-testid="tip-option"][data-setting="${setting}"]`)];
const option = (setting, value) => document.querySelector(`[data-testid="tip-option"][data-setting="${setting}"][data-value="${value}"]`);
// A missing option or button fails on the assertion, not inside fireEvent.
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const pick = (setting, value) => fireEvent.click(present(option(setting, value), `${setting}=${value}`));
const press = (testId) => fireEvent.click(present(screen.queryByTestId(testId), testId));
const previews = () => [...document.querySelectorAll('[data-testid="tip-preview"]')];
const previewOf = (setting, value) => present(option(setting, value), `${setting}=${value}`).closest('[data-testid="tip-card"]').querySelector('[data-testid="tip-preview"]');

const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
const onMac = (yes) => Object.defineProperty(window.navigator, 'platform', { value: yes ? 'MacIntel' : 'Win32', configurable: true });

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  onMac(true);
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: OWN, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Clients', name: 'Clients' }],
    selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  if (realPlatform) Object.defineProperty(window.navigator, 'platform', realPlatform);
  else delete window.navigator.platform;
});

describe('the registry', () => {
  it('holds tips 3-12 back: only tips 1 and 2 are delivered', () => {
    expect(TIPS_READY).toBe(2);
    for (let n = 3; n <= 12; n++) {
      expect(TIPS[n - 1].ready).toBe(false);
      expect(tipForRow(tipRow(n))).toBeNull();
    }
  });

  it('gives every tip 2-12 groups of options, and tip 2 keeps its one setting', () => {
    expect(TIPS[1].groups?.map((g) => g.setting)).toEqual(['sidebarFolders']);
    expect(TIPS[1].groups[0].options.map((o) => o.value)).toEqual(['tabs', 'shared', 'tree']);
    for (let n = 3; n <= 12; n++) {
      const tip = TIPS[n - 1];
      expect(tip.groups.map((g) => g.setting), `tip ${n}`).toEqual(Object.keys(EXPECT[n].groups));
      for (const group of tip.groups) {
        expect(group.options.map((o) => String(o.value)), `tip ${n} ${group.setting}`).toEqual(EXPECT[n].groups[group.setting]);
      }
      expect(tip.settingsAt).toEqual(EXPECT[n].at);
    }
  });

  it('has plain English copy for every tip: title, teaser, intro and each option', () => {
    for (let n = 3; n <= 12; n++) {
      const tip = TIPS[n - 1];
      expect(tip.groups, `tip ${n}`).toBeTruthy();
      const keys = [tip.titleKey, tip.teaserKey, tip.introKey,
        ...tip.groups.flatMap((g) => [g.introKey, ...g.options.flatMap((o) => [o.labelKey, o.hintKey])])].filter(Boolean);
      expect(tip.teaserKey, `tip ${n}`).toBe(`tips.t${n}.teaser`);
      expect(tip.introKey, `tip ${n}`).toBe(`tips.t${n}.intro`);
      for (const key of keys) {
        expect(en[key] ?? en[`${key}_other`], key).toBeTruthy();
        expect(en[key] ?? '', key).not.toMatch(/—/);
      }
    }
  });
});

describe('a tip can be rendered without being delivered', () => {
  it('TipBody draws any tip from its registry entry', () => {
    expect(typeof TipMessageViewModule.TipBody).toBe('function');
    const { TipBody } = TipMessageViewModule;
    render(<TipBody tip={TIPS[11]} />);
    expect(screen.getByTestId('tip-art').getAttribute('src')).toMatch(/tip-12-backups/);
    expect(optionsOf('backupSchedule')).toHaveLength(4);
  });
});

for (let n = 3; n <= 12; n++) {
  describe(`tip ${n}`, () => {
    it('reads as the tip with its title, intro and options from the registry', () => {
      openTip(n);
      expect(screen.getByRole('heading', { name: t(`tips.t${n}.title`) })).toBeTruthy();
      expect(present(screen.queryByTestId('tip-options'), 'tip-options').textContent).toContain(t(`tips.t${n}.intro`));
      expect(groupSettings()).toEqual(Object.keys(EXPECT[n].groups));
      for (const [setting, values] of Object.entries(EXPECT[n].groups)) {
        const shown = optionsOf(setting);
        expect(shown.map((o) => o.dataset.value)).toEqual(values);
        const group = TIPS[n - 1].groups.find((g) => g.setting === setting);
        shown.forEach((o, i) => {
          const spec = group.options[i];
          expect(o.textContent).toContain(spec.labelKey ? t(spec.labelKey) : spec.label);
        });
      }
    });

    it('applies a click at once and marks only the chosen option', () => {
      openTip(n);
      for (const [setting, values] of Object.entries(EXPECT[n].groups)) {
        for (const value of [...values].reverse()) {
          pick(setting, value);
          expect(READ[setting](), `${setting} ${value}`).toBe(value);
          expect(option(setting, value).getAttribute('aria-pressed')).toBe('true');
          for (const other of values.filter((v) => v !== value)) {
            expect(option(setting, other).getAttribute('aria-pressed')).toBe('false');
          }
        }
      }
    });

    it('Reset puts every setting the tip touches back to a new install\'s', () => {
      openTip(n);
      // Away from the default in every group, the last first: an earlier group can switch a later
      // one off (notifications off takes the sound with it).
      for (const [setting, values] of Object.entries(EXPECT[n].groups).reverse()) {
        const now = READ[setting]();
        pick(setting, values.find((v) => v !== now));
        expect(READ[setting]()).not.toBe(now);
      }
      if (n === 8) pick('markAsReadMode', 'delay');
      press('tip-reset');
      const initial = useSettingsStore.getInitialState();
      for (const field of RESET_FIELDS[n] || []) expect(S()[field], field).toEqual(initial[field]);
      if (n === 5) {
        const theme = useThemeStore.getInitialState();
        expect(useThemeStore.getState()).toMatchObject({ theme: theme.theme, palette: theme.palette });
      }
    });

    it('opens the exact Settings page for more', () => {
      const onOpenSettings = vi.fn();
      openTip(n, { onOpenSettings });
      press('tip-more-settings');
      expect(onOpenSettings).toHaveBeenCalledWith(EXPECT[n].at);
    });
  });
}

// The tips whose options have a sample: it is the app's own, over the person's mail.
const WITH_PREVIEWS = [3, 4, 5, 6, 7, 8, 11];
const PLAIN = [9, 10, 12];

describe('samples of the person\'s own mail', () => {
  for (const n of WITH_PREVIEWS) {
    it(`tip ${n} draws every option over the newest messages, not the sample cast`, () => {
      openTip(n);
      const cards = document.querySelectorAll('[data-testid="tip-card"]');
      expect(previews()).toHaveLength(cards.length);
      for (const preview of previews()) {
        expect(preview.textContent).toContain('Joanna Kim');
        expect(preview.textContent).not.toMatch(/Nell Okafor|Priya Raines|Rack & Rind/);
      }
      expect(previews().some((p) => p.textContent.includes('Lunch with Joanna Kim'))).toBe(true);
    });

    it(`tip ${n} masks names and subjects in privacy mode, as the list does`, () => {
      const hydrated = vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
      usePrivacyStore.setState({ enabled: true, peek: false, captureMask: false });
      setPrivacyDictionary(buildNameDictionary({ names: ['Joanna Kim', 'Ravi Mehta'] }), { ready: true });
      try {
        openTip(n);
        expect(previews().length).toBeGreaterThan(0);
        for (const preview of previews()) expect(preview.textContent).not.toMatch(/Joanna|Kim|Ravi|Mehta/);
      } finally {
        usePrivacyStore.setState({ enabled: false });
        setPrivacyDictionary(null, { ready: false });
        hydrated.mockRestore();
      }
    });
  }

  it('with no mail at all draws the sample messages', () => {
    useMailStore.setState({ sortedEmails: [] });
    openTip(3);
    expect(previews()).toHaveLength(2);
    for (const preview of previews()) expect(preview.textContent).toContain('Rack & Rind');
  });

  for (const n of PLAIN) {
    it(`tip ${n} has no sample in Settings, so its options are plain choices`, () => {
      openTip(n);
      expect(previews()).toHaveLength(0);
    });
  }
});

describe('each sample shows its option', () => {
  it('tip 3: the reading pane beside or below the list', () => {
    openTip(3);
    expect(previewOf('layoutMode', 'three-column').querySelector('.preview-mail-layout:not(.preview-mail-below)')).not.toBeNull();
    expect(previewOf('layoutMode', 'two-column').querySelector('.preview-mail-below')).not.toBeNull();
  });

  it('tip 4: grouped, expandable and one row per message', () => {
    openTip(4);
    expect(previewOf('threadMode', 'grouped').querySelector('.preview-thread-members')).toBeNull();
    expect(previewOf('threadMode', 'expandable').querySelector('.preview-thread-members')).not.toBeNull();
    expect(previewOf('threadMode', 'flat').querySelector('.preview-thread-summary')).toBeNull();
  });

  it('tip 5: each theme in the current palette, each palette in the current theme', () => {
    useThemeStore.setState({ theme: 'light', palette: 'teal' });
    openTip(5);
    for (const theme of ['light', 'dark']) {
      const sample = previewOf('theme', theme).querySelector('.color-option-preview');
      expect(sample.dataset).toMatchObject({ theme, palette: 'teal' });
    }
    for (const palette of EXPECT[5].groups.palette) {
      expect(previewOf('palette', palette).querySelector('.color-option-preview').dataset).toMatchObject({ theme: 'light', palette });
    }
  });

  it('tip 6: each preset\'s row and reader bar, drawn by the quick actions samples', () => {
    openTip(6);
    for (const preset of EXPECT[6].groups.quickActionPreset) {
      const preview = previewOf('quickActionPreset', preset);
      expect(preview.querySelectorAll('[data-quick-actions-preview]').length).toBeGreaterThanOrEqual(2);
      expect(preview.querySelector('[data-testid="email-row"]')).not.toBeNull();
    }
  });

  it('tip 7: the swiped row uncovers the side\'s action', () => {
    openTip(7);
    for (const [setting, values] of [['swipeLeftAction', EXPECT[7].groups.swipeLeftAction], ['swipeRightAction', EXPECT[7].groups.swipeRightAction]]) {
      for (const value of values) {
        expect(within(previewOf(setting, value)).getByTestId('swipe-backdrop').dataset.action).toBe(value);
      }
    }
  });

  it('tip 8: the opened message read at once, after the delay, or left unread', () => {
    openTip(8);
    const row = (value) => previewOf('markAsReadMode', value).querySelector('.preview-message-row');
    expect(row('auto').dataset.read).toBe('true');
    expect(row('manual').dataset.read).toBeUndefined();
  });

  it('tip 11: rows in one line or two, their density and preview lines', () => {
    openTip(11);
    const rows = (setting, value) => previewOf(setting, value).querySelector('.preview-message-rows');
    expect(rows('emailListStyle', 'default').classList.contains('preview-single-line')).toBe(true);
    expect(rows('emailListStyle', 'compact').classList.contains('preview-single-line')).toBe(false);
    expect(rows('listDensity', 'compact').dataset.listDensity).toBe('compact');
    // The first rows are the shown ones; the hidden copy under them holds the tallest state's height.
    expect(rows('listPreviewLines', 0).querySelector('.preview-message-snippet')).toBeNull();
    expect(rows('listPreviewLines', 2).querySelector('.preview-message-snippet').style.WebkitLineClamp).toBe('2');
  });
});

describe('options the app would refuse now are off, and say why', () => {
  const offWith = (setting, value, reasonKey) => {
    const o = present(option(setting, value), `${setting}=${value}`);
    expect(o.disabled, `${setting} ${value}`).toBe(true);
    expect(o.textContent).toContain(t(reasonKey));
    const before = READ[setting]();
    fireEvent.click(o);
    expect(READ[setting]()).toBe(before);
  };

  it('tips 3 and 11 in the Chat view: the list layout is the Email view\'s', () => {
    useSettingsStore.setState({ viewStyle: 'chat' });
    openTip(3);
    offWith('layoutMode', 'two-column', 'tips.emailViewOnly');
    cleanup();
    openTip(11);
    offWith('listDensity', 'compact', 'tips.emailViewOnly');
  });

  it('tip 7 while swipes are off', () => {
    useSettingsStore.setState({ trackpadSwipeEnabled: false });
    openTip(7);
    offWith('swipeLeftAction', 'delete', 'tips.t7.swipesOff');
    offWith('swipeRightAction', 'star', 'tips.t7.swipesOff');
  });

  it('tip 10: the sound waits for notifications, and only a Mac picks one', () => {
    useSettingsStore.getState().setNotificationEnabled(false);
    openTip(10);
    offWith('notificationSound', 'Ping', 'tips.t10.soundNeedsOn');
    cleanup();
    onMac(false);
    openTip(10);
    expect(groupSettings()).toEqual(['notifications']);
  });

  it('tip 12: automatic backup is Premium, as on the Schedule page', () => {
    useSettingsStore.setState({ billingProfile: null, backupGlobalEnabled: true });
    openTip(12);
    expect(present(option('backupSchedule', 'off')).getAttribute('aria-pressed')).toBe('true');
    offWith('backupSchedule', 'daily', 'tips.t12.premium');
    expect(option('backupSchedule', 'off').disabled).toBe(false);
  });
});

describe('details', () => {
  it('tip 8: a new delay starts at 3 seconds, an existing one is kept', () => {
    useSettingsStore.setState({ markAsReadMode: 'auto', markAsReadDelay: 7 });
    openTip(8);
    pick('markAsReadMode', 'delay');
    expect(S()).toMatchObject({ markAsReadMode: 'delay', markAsReadDelay: 3 });
    cleanup();
    useSettingsStore.setState({ markAsReadMode: 'delay', markAsReadDelay: 5 });
    openTip(8);
    expect(present(option('markAsReadMode', 'delay')).textContent).toContain(t('common.secondCount', { count: 5 }));
    pick('markAsReadMode', 'delay');
    expect(S().markAsReadDelay).toBe(5);
  });

  it('tip 9: the delay goes through the send setting, with undo send on with it', () => {
    openTip(9);
    pick('sendDelay', '30');
    expect(S()).toMatchObject({ sendDelay: 30, undoSendEnabled: true, undoSendDelay: 30 });
  });

  it('tip 12: a frequency turns automatic backup on, Off turns it off', () => {
    openTip(12);
    pick('backupSchedule', 'weekly');
    expect(S()).toMatchObject({ backupGlobalEnabled: true });
    expect(S().backupGlobalConfig.interval).toBe('weekly');
    pick('backupSchedule', 'off');
    expect(S().backupGlobalEnabled).toBe(false);
  });

  it('tip 6: picking a preset is the same as picking it in Settings', () => {
    openTip(6);
    pick('quickActionPreset', 'gmail');
    expect(activeQuickActionPreset(S().quickActions)).toBe('gmail');
  });
});
