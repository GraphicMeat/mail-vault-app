// @vitest-environment jsdom
//
// Daily tips 3-12: each changes one or more settings with big options, every
// option full width and drawn by the app's own preview over the person's own
// mail. One click applies; Reset puts every setting the tip touches back to a
// new install's default; "More like this" opens the exact Settings page.
// None of them is delivered yet: they render here from the registry directly.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';
import en from '../../../i18n/locales/en.json';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
  previewNotificationSound: vi.fn().mockResolvedValue(undefined),
}));
// The app icon switch is native; the tip goes through it as Settings does (AppIconSettings).
const appIconApply = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/appIcon', async (importOriginal) => ({
  ...(await importOriginal()),
  applyAppIcon: appIconApply,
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
const { APP_ICON_NAMES } = await import('../../../utils/appIconOptions');
const { APP_ICONS } = await import('../../../utils/appIconImages');
const { PALETTE_TOKENS } = await import('../../../utils/paletteTokens');
const { customTokens } = await import('../../../utils/customPalette');
const { normalizeQuickActions } = await import('../../../utils/quickActions');
const { TIP_SETTINGS } = await import('../tipSettings');
const { TIPS, TIPS_READY, tipForRow } = await import('../../../data/tips.js');
const api = await import('../../../services/api');
const TipMessageViewModule = await import('../TipMessageView');
const { TipMessageView } = TipMessageViewModule;

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };

// What each tip offers, per group in order, and where "More like this" goes: the page, and the
// setting it lands on (`labelKey`, a search destination), as a search result does.
const EXPECT = {
  3: { at: { tab: 'appearance', section: 'window', labelKey: 'workspace.readingPane' }, groups: { layoutMode: ['three-column', 'two-column'] } },
  4: { at: { tab: 'appearance', section: 'reading', labelKey: 'settings.appearance.threadMode' }, groups: { threadMode: ['grouped', 'expandable', 'flat'] } },
  5: { at: { tab: 'appearance', section: 'colors', labelKey: 'settings.appearance.theme' }, groups: {
    theme: ['light', 'dark'], palette: ['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'blue', 'custom'],
    appIcon: ['purple', 'teal', 'red', 'blue', 'green', 'sand', 'clay', 'sage', 'stone'] } },
  6: { at: { tab: 'appearance', section: 'quick-actions', labelKey: 'quickActions.presets' }, groups: {
    quickActionPreset: ['mailvault', 'gmail', 'outlook', 'thunderbird'], quickActionPalette: ['neutral', 'semantic', 'custom'] } },
  7: { at: { tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.swipe.title' }, groups: {
    swipeLeftAction: ['archive', 'delete', 'snooze'], swipeRightAction: ['toggleRead', 'star'] } },
  8: { at: { tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.markEmailsRead' }, groups: { markAsReadMode: ['auto', 'delay', 'manual'] } },
  9: { at: { tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.sendDelay' }, groups: { sendDelay: ['0', '15', '30', '60'] } },
  10: { at: { tab: 'mail-preferences', section: 'notifications', labelKey: 'settings.notifications.enableDesktopNotifications' }, groups: {
    notifications: ['on', 'off'], notificationSound: ['Glass', 'Ping', 'Pop', 'Purr', 'Tink', 'none'] } },
  11: { at: { tab: 'appearance', section: 'message-list', labelKey: 'workspace.messageRows' }, groups: {
    emailListStyle: ['compact', 'default'], listDensity: ['comfortable', 'compact'], listPreviewLines: ['0', '1', '2', '3'] } },
  12: { at: { tab: 'backup', section: 'schedule', labelKey: 'settings.backup.schedule.automaticBackup' }, groups: { backupSchedule: ['off', 'daily', 'weekly', 'hourly'] } },
};

// Each setting as the stores hold it, in the options' terms.
const READ = {
  layoutMode: () => S().layoutMode,
  threadMode: () => S().threadMode,
  theme: () => useThemeStore.getState().theme,
  palette: () => useThemeStore.getState().palette,
  appIcon: () => S().appIcon,
  // The preset as the tip reads it: its buttons, whatever their colours (the colours are a group of their own).
  quickActionPreset: () => TIP_SETTINGS.quickActionPreset.read(S()),
  quickActionPalette: () => normalizeQuickActions(S().quickActions).defaults.row.palette,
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
  3: ['layoutMode'], 4: ['threadMode'], 5: ['appIcon'], 6: ['quickActions'], 7: ['swipeLeftAction', 'swipeRightAction'],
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
const optionsOf = (setting) => { showGroup(setting); return [...document.querySelectorAll(`[data-testid="tip-option"][data-setting="${setting}"]`)]; };
const findOption = (setting, value) => document.querySelector(`[data-testid="tip-option"][data-setting="${setting}"][data-value="${value}"]`);
// A tip with `tabs` shows one group at a time: its tab opens the group first.
const groupOf = (setting) => TIPS.flatMap((tip) => tip.groups || []).find((g) => g.setting === setting);
const tabOf = (setting) => {
  const group = groupOf(setting);
  return group?.tabKey ? screen.queryByRole('tab', { name: t(group.tabKey) }) : null;
};
function showGroup(setting) {
  if (document.querySelector(`[data-testid="tip-group"][data-setting="${setting}"]`)) return;
  const tab = tabOf(setting);
  if (tab) fireEvent.click(tab);
}
const option = (setting, value) => { showGroup(setting); return findOption(setting, value); };
// A missing option or button fails on the assertion, not inside fireEvent.
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const pick = (setting, value) => fireEvent.click(present(option(setting, value), `${setting}=${value}`));
const press = (testId) => fireEvent.click(present(screen.queryByTestId(testId), testId));
// The app icon is set after the native switch answers: let it.
const settle = () => act(async () => {});
const previews = () => [...document.querySelectorAll('[data-testid="tip-preview"]')];
const previewOf = (setting, value) => present(option(setting, value), `${setting}=${value}`).closest('[data-testid="tip-card"]').querySelector('[data-testid="tip-preview"]');
const tabNames = () => [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);

const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
const onMac = (yes) => Object.defineProperty(window.navigator, 'platform', { value: yes ? 'MacIntel' : 'Win32', configurable: true });

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  onMac(true);
  appIconApply.mockReset();
  appIconApply.mockResolvedValue(undefined);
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
  it('delivers every tip: all 25 are ready', () => {
    expect(TIPS_READY).toBe(TIPS.length);
    for (let n = 1; n <= TIPS.length; n++) {
      expect(TIPS[n - 1].ready).toBe(true);
      expect(tipForRow(tipRow(n))?.n).toBe(n);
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

  it('shows tips 5, 6 and 11 as tabs (tip 11: Rows, Spacing and Preview), and no other tip', () => {
    for (let n = 2; n <= 12; n++) expect(!!TIPS[n - 1].tabs, `tip ${n}`).toBe([5, 6, 11].includes(n));
    expect(TIPS[10].groups.map((g) => en[g.tabKey])).toEqual(['Rows', 'Spacing', 'Message preview']);
  });

  it('has plain English copy for every tip: title, teaser, intro and each option', () => {
    for (let n = 3; n <= 12; n++) {
      const tip = TIPS[n - 1];
      expect(tip.groups, `tip ${n}`).toBeTruthy();
      const keys = [tip.titleKey, tip.teaserKey, tip.introKey,
        ...tip.groups.flatMap((g) => [g.introKey, g.tabKey, ...g.options.flatMap((o) => [o.labelKey, o.hintKey])])].filter(Boolean);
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
      if (TIPS[n - 1].tabs) {
        expect(tabNames()).toEqual(TIPS[n - 1].groups.map((g) => t(g.tabKey)));
        expect(groupSettings()).toEqual([TIPS[n - 1].groups[0].setting]);
      } else {
        expect(groupSettings()).toEqual(Object.keys(EXPECT[n].groups));
      }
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

    it('applies a click at once and marks only the chosen option', async () => {
      openTip(n);
      for (const [setting, values] of Object.entries(EXPECT[n].groups)) {
        for (const value of [...values].reverse()) {
          pick(setting, value);
          await settle();
          expect(READ[setting](), `${setting} ${value}`).toBe(value);
          expect(option(setting, value).getAttribute('aria-pressed')).toBe('true');
          for (const other of values.filter((v) => v !== value)) {
            expect(option(setting, other).getAttribute('aria-pressed')).toBe('false');
          }
        }
      }
    });

    it('Reset puts every setting the tip touches back to a new install\'s', async () => {
      openTip(n);
      // Away from the default in every group, the last first: an earlier group can switch a later
      // one off (notifications off takes the sound with it).
      for (const [setting, values] of Object.entries(EXPECT[n].groups).reverse()) {
        const now = READ[setting]();
        pick(setting, values.find((v) => v !== now));
        await settle();
        expect(READ[setting]()).not.toBe(now);
      }
      if (n === 8) pick('markAsReadMode', 'delay');
      press('tip-reset');
      await settle();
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
      // Regular here: a page Regular shows (Colors) opens as it is, any other in Advanced for
      // that visit (SettingsPage `initialSessionAdvanced`).
      expect(onOpenSettings).toHaveBeenCalledWith(n === 5 ? EXPECT[n].at : { ...EXPECT[n].at, sessionAdvanced: true });
    });
  });
}

// The tips whose every sample is drawn over the person's newest mail.
const OWN_MAIL = [3, 4, 5, 6, 7, 8, 9, 11];

describe('samples of the person\'s own mail', () => {
  it('every option of tips 3-12 has a sample, save the silent sound', () => {
    for (let n = 3; n <= 12; n++) {
      openTip(n);
      for (const card of document.querySelectorAll('[data-testid="tip-card"]')) {
        const o = card.querySelector('[data-testid="tip-option"]');
        const silent = o.dataset.setting === 'notificationSound' && o.dataset.value === 'none';
        expect(!!card.querySelector('[data-testid="tip-preview"]'), `tip ${n} ${o.dataset.setting}=${o.dataset.value}`).toBe(!silent);
      }
      cleanup();
    }
  });

  for (const n of OWN_MAIL) {
    it(`tip ${n} draws every option over the newest messages, not the sample cast`, () => {
      openTip(n);
      const cards = document.querySelectorAll('[data-testid="tip-card"]');
      expect(previews()).toHaveLength(cards.length);
      // The app icons are pictures of the icon, not of mail.
      for (const preview of previews().filter((p) => p.dataset.kind !== 'appIcon')) {
        expect(preview.textContent).toContain('Joanna Kim');
        expect(preview.textContent).not.toMatch(/Nell Okafor|Priya Raines|Rack & Rind/);
      }
      expect(previews().some((p) => p.textContent.includes('Lunch with Joanna Kim'))).toBe(true);
    });
  }

  for (let n = 3; n <= 12; n++) {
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
});

describe('each sample shows its option', () => {
  // The mini app window of each option (more in miniWorkspace.test.jsx).
  const mini = (setting, value) => present(previewOf(setting, value).querySelector('[data-testid="mini-workspace"]'), `${setting}=${value}`);

  it('tip 3: the reading pane beside or below the list', () => {
    openTip(3);
    expect(mini('layoutMode', 'three-column').dataset.layout).toBe('beside');
    expect(mini('layoutMode', 'two-column').dataset.layout).toBe('below');
  });

  it('tip 4: grouped, expandable and one row per message', () => {
    openTip(4);
    expect(mini('threadMode', 'grouped').querySelector('[data-testid="thread-member-row"]')).toBeNull();
    expect(mini('threadMode', 'expandable').querySelector('[data-testid="thread-member-row"]')).not.toBeNull();
    expect(mini('threadMode', 'flat').querySelector('[data-testid="mini-count"]')).toBeNull();
  });

  it('tip 5: each theme in the current palette, each palette in the current theme', () => {
    useThemeStore.setState({ theme: 'light', palette: 'teal' });
    openTip(5);
    for (const theme of ['light', 'dark']) {
      expect(mini('theme', theme).dataset).toMatchObject({ theme, palette: 'teal' });
    }
    for (const palette of EXPECT[5].groups.palette) {
      expect(mini('palette', palette).dataset).toMatchObject({ theme: 'light', palette });
    }
  });

  it('tip 6: each preset in a live app window of the newest messages, its reader open (more in tip6Playground.test.jsx)', () => {
    openTip(6);
    for (const preset of EXPECT[6].groups.quickActionPreset) {
      const sample = mini('quickActionPreset', preset);
      expect(sample.hasAttribute('inert'), preset).toBe(false);
      expect(sample.querySelectorAll('[data-testid="email-row"]'), preset).toHaveLength(OWN.length);
      expect(sample.querySelector('[data-testid="mini-reader"]'), preset).not.toBeNull();
    }
  });

  it('tip 7: in the app window, the open row slid aside uncovers the side\'s action', () => {
    openTip(7);
    for (const [setting, side] of [['swipeLeftAction', 'left'], ['swipeRightAction', 'right']]) {
      for (const value of EXPECT[7].groups[setting]) {
        const sample = mini(setting, value);
        expect(within(sample).getByTestId('swipe-backdrop').dataset.action).toBe(value);
        const row = present(sample.querySelector('[data-testid="swipe-row"]'), `${setting}=${value} row`);
        expect(row.querySelector('[data-testid="email-row"]').dataset.uid).toBe('1');
        expect(row.style.transform, `${setting}=${value}`).toBe(`translateX(${side === 'left' ? '-' : ''}38%)`);
      }
    }
  });

  it('tip 7: the sample row plays its swipe on a click, and leaves the setting alone', () => {
    vi.useFakeTimers();
    try {
      openTip(7);
      const before = S().swipeLeftAction;
      const sample = mini('swipeLeftAction', 'delete');
      expect(sample.hasAttribute('inert')).toBe(false);
      const play = present(sample.querySelector('[data-testid="swipe-play"]'), 'play');
      expect(play.closest('[inert]')).toBeNull();
      fireEvent.click(play);
      const row = sample.querySelector('[data-testid="swipe-row"]');
      expect(row.style.transform).toBe('translateX(0)');
      act(() => { vi.advanceTimersByTime(1000); });
      expect(row.style.transform).toBe('translateX(-38%)');
      expect(S().swipeLeftAction).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tip 8: immediately and after a short delay loop forever, manually stays unread, and nothing needs a Replay', () => {
    vi.useFakeTimers();
    try {
      useSettingsStore.setState({ markAsReadMode: 'manual', markAsReadDelay: 5 });
      openTip(8);
      const sample = (value) => present(previewOf('markAsReadMode', value).querySelector('[data-testid="mark-read-sample"]'), value);
      const read = (value) => sample(value).dataset.read;
      const subject = (value) => mini('markAsReadMode', value).querySelector('[data-testid="mini-row"] [data-testid="row-subject"]');
      const bar = () => mini('markAsReadMode', 'delay').querySelector('[role="progressbar"].read-delay-progress');
      const at = (ms) => act(() => { vi.advanceTimersByTime(ms); });
      for (const value of ['auto', 'delay', 'manual']) {
        expect(read(value), value).toBe('false');
        expect(subject(value).className, value).toMatch(/font-semibold/);
      }
      expect(document.querySelector('[data-testid="tip-replay"]')).toBeNull();
      // A delay not picked yet is shown at the 3 seconds picking it sets.
      expect(present(bar(), 'progress').style.getPropertyValue('--read-delay-duration')).toBe('3000ms');
      const firstBar = bar();
      // t = 500: both still opening.
      at(500);
      expect(read('auto')).toBe('false');
      // t = 700: read at once (as the list draws a read row); the delay still runs.
      at(200);
      expect(read('auto')).toBe('true');
      expect(subject('auto').className).not.toMatch(/font-semibold/);
      expect(read('delay')).toBe('false');
      // t = 2000: still held read. t = 2200: unread again, and t = 2800 read again.
      at(1300);
      expect(read('auto')).toBe('true');
      at(200);
      expect(read('auto')).toBe('false');
      at(600);
      expect(read('auto')).toBe('true');
      expect(read('delay')).toBe('false');
      // t = 3100: the delay's 3 seconds are up. Held to t = 4500, then unread with a fresh bar.
      at(300);
      expect(read('delay')).toBe('true');
      at(1300);
      expect(read('delay')).toBe('true');
      at(200);
      expect(read('delay')).toBe('false');
      expect(present(bar(), 'progress again')).not.toBe(firstBar);
      // t = 7600: read; t = 9100: unread once more. It never stops.
      at(3000);
      expect(read('delay')).toBe('true');
      at(1500);
      expect(read('delay')).toBe('false');
      at(60000);
      expect(read('manual')).toBe('false');
      expect(subject('manual').className).toMatch(/font-semibold/);
      expect(S().markAsReadMode).toBe('manual');
      // The store's own row is never touched.
      expect(OWN[0].flags).toEqual(['\\Seen']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tip 8: with reduced motion nothing loops: each shows its end state, with a caption', () => {
    const real = window.matchMedia;
    window.matchMedia = (query) => ({
      matches: /prefers-reduced-motion:\s*reduce/.test(query), media: query,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    });
    vi.useFakeTimers();
    try {
      openTip(8);
      const sample = (value) => present(previewOf('markAsReadMode', value).querySelector('[data-testid="mark-read-sample"]'), value);
      const caption = (value) => previewOf('markAsReadMode', value).querySelector('[data-testid="mark-read-still"]');
      expect(sample('auto').dataset.read).toBe('true');
      expect(sample('delay').dataset.read).toBe('true');
      expect(sample('manual').dataset.read).toBe('false');
      expect(present(caption('auto'), 'auto caption').textContent).toBe(t('tips.t8.stillAuto'));
      expect(present(caption('delay'), 'delay caption').textContent)
        .toBe(t('tips.t8.stillDelay', { seconds: t('common.secondCount', { count: 3 }) }));
      expect(previewOf('markAsReadMode', 'delay').querySelector('[role="progressbar"]')).toBeNull();
      act(() => { vi.advanceTimersByTime(20000); });
      expect(sample('auto').dataset.read).toBe('true');
      expect(sample('delay').dataset.read).toBe('true');
      expect(sample('manual').dataset.read).toBe('false');
    } finally {
      vi.useRealTimers();
      window.matchMedia = real;
    }
  });

  it('tip 9: the app window with the send toast counting the option\'s time down, or Sent with no Undo', () => {
    vi.useFakeTimers();
    try {
      openTip(9);
      const toast = (value) => present(previewOf('sendDelay', value).querySelector('[data-testid="undo-send-sample"]'), `toast ${value}`);
      expect(mini('sendDelay', 15)).toBeTruthy();
      expect(toast(0).textContent).toContain(t('undoSend.sent'));
      expect(toast(0).textContent).not.toContain(t('undoSend.undo'));
      expect(toast(15).textContent).toContain(t('undoSend.sendingIn'));
      expect(toast(15).textContent).toContain(t('common.secondCount', { count: 15 }));
      expect(toast(15).textContent).toContain(t('undoSend.undo'));
      expect(toast(15).textContent).toContain('Lunch with Joanna Kim');
      expect(toast(60).textContent).toContain('1:00');
      act(() => { vi.advanceTimersByTime(1000); });
      expect(toast(15).textContent).toContain(t('common.secondCount', { count: 14 }));
      expect(toast(60).textContent).toContain(t('common.secondCount', { count: 59 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('tip 10: a notification banner of the newest email for On, none for Off', () => {
    openTip(10);
    const on = previewOf('notifications', 'on');
    const banner = present(on.querySelector('[data-testid="notification-banner"]'), 'banner');
    expect(banner.querySelector('[data-testid="notification-title"]').textContent).toBe('Joanna Kim');
    expect(banner.querySelector('[data-testid="notification-body"]').textContent).toBe('Lunch with Joanna Kim');
    expect(banner.textContent).toContain('MailVault');
    const off = previewOf('notifications', 'off');
    expect(off.querySelector('[data-testid="notification-banner"]')).toBeNull();
    expect(off.textContent).toContain(t('tips.t10.noBanners'));
  });

  it('tip 10: with previews hidden the banner names only the account, as the app sends it', () => {
    useSettingsStore.getState().setNotificationShowPreview(false);
    openTip(10);
    const banner = present(previewOf('notifications', 'on').querySelector('[data-testid="notification-banner"]'), 'banner');
    expect(banner.querySelector('[data-testid="notification-title"]').textContent).toBe(t('notify.arrival.newEmail'));
    expect(banner.querySelector('[data-testid="notification-body"]').textContent).toBe(t('notify.arrival.singlePrivateBody', { accountEmail: 'ann@example.com' }));
    expect(banner.textContent).not.toMatch(/Joanna|Lunch/);
  });

  it('tip 10: with previews hidden, privacy mode masks the account address too', () => {
    const hydrated = vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true, peek: false, captureMask: false });
    setPrivacyDictionary(buildNameDictionary({ names: ['Joanna Kim', 'Ann Lee'] }), { ready: true });
    try {
      useSettingsStore.getState().setNotificationShowPreview(false);
      openTip(10);
      const banner = present(previewOf('notifications', 'on').querySelector('[data-testid="notification-banner"]'), 'banner');
      expect(banner.textContent).not.toMatch(/ann@example\.com|ann@|example\.com/);
    } finally {
      usePrivacyStore.setState({ enabled: false });
      setPrivacyDictionary(null, { ready: false });
      hydrated.mockRestore();
    }
  });

  it('tip 10: each sound plays on its own button, the silent one has none, and nothing is picked', () => {
    api.previewNotificationSound.mockClear();
    openTip(10);
    const before = S().notificationSettings.sound;
    for (const sound of ['Glass', 'Ping', 'Pop', 'Purr', 'Tink']) {
      const card = option('notificationSound', sound).closest('[data-testid="tip-card"]');
      const play = present(card.querySelector('[data-testid="sound-play"]'), sound);
      expect(play.closest('button[data-testid="tip-option"]')).toBeNull();
      expect(play.closest('[aria-hidden="true"]')).toBeNull();
      expect(play.getAttribute('aria-label')).toBe(t('tips.t10.play', { sound }));
    }
    expect(option('notificationSound', 'none').closest('[data-testid="tip-card"]').querySelector('[data-testid="sound-play"]')).toBeNull();
    const ping = option('notificationSound', 'Ping').closest('[data-testid="tip-card"]').querySelector('[data-testid="sound-play"]');
    fireEvent.click(ping);
    expect(api.previewNotificationSound).toHaveBeenCalledWith('Ping');
    expect(S().notificationSettings.sound).toBe(before);
  });

  it('tip 12: the account row in the sidebar with its backup check and next run, or nothing when off', () => {
    openTip(12);
    const off = previewOf('backupSchedule', 'off');
    expect(off.querySelector('[data-testid="backup-account-row"]').textContent).toContain('Ann Lee');
    expect(off.querySelector('.sidebar-backup-status')).toBeNull();
    expect(off.textContent).toContain(t('tips.t12.backupsOff'));
    for (const interval of ['daily', 'weekly', 'hourly']) {
      const preview = previewOf('backupSchedule', interval);
      expect(preview.querySelector('[data-testid="backup-account-row"]').textContent, interval).toContain('Ann Lee');
      const chip = present(preview.querySelector('.sidebar-backup-status'), `${interval} chip`);
      expect(chip.dataset.health).toBe('success');
      expect(chip.getAttribute('aria-label')).toBe(t('sidebar.backupUpDate'));
      expect(preview.textContent, interval).toContain(t(`tips.t12.next.${interval}`));
    }
  });

  it('tip 5: beside each colour set\'s window, its colours as named swatches, exact to the stylesheet', () => {
    useThemeStore.setState({ theme: 'light', palette: 'teal' });
    openTip(5);
    const names = [t('settings.colors.seedAccent'), t('settings.colors.seedBg'), t('tips.t5.swatchSurface'), t('settings.colors.seedText')];
    const check = (setting, value, palette, theme) => {
      const preview = previewOf(setting, value);
      const swatches = present(preview.querySelector('[data-testid="palette-swatches"]'), `${setting}=${value} swatches`);
      const win = preview.querySelector('[data-testid="mini-workspace"]');
      // Beside the window: the window and the swatches side by side, neither inside the other.
      expect(win.contains(swatches) || swatches.contains(win), `${setting}=${value}`).toBe(false);
      expect(win.parentElement.parentElement.contains(swatches), `${setting}=${value}`).toBe(true);
      const each = [...swatches.querySelectorAll('[data-testid="palette-swatch"]')];
      expect(each.map((sw) => sw.dataset.token), `${setting}=${value}`).toEqual(['accent', 'bg', 'surface', 'text']);
      expect(each.map((sw) => sw.textContent.trim()), `${setting}=${value}`).toEqual(names);
      expect(each.map((sw) => sw.dataset.hex), `${setting}=${value}`)
        .toEqual(['accent', 'bg', 'surface', 'text'].map((token) => (palette === 'custom'
          ? customTokens(useThemeStore.getState().customPalette, theme)[token] : PALETTE_TOKENS[palette][theme][token])));
    };
    for (const palette of EXPECT[5].groups.palette) check('palette', palette, palette, 'light');
    // Light or dark: the current colour set in each.
    for (const theme of ['light', 'dark']) check('theme', theme, 'teal', theme);
  });

  it('tip 5: Apply with nothing pasted picks the Custom colours, no warning', () => {
    useThemeStore.setState({ theme: 'dark', palette: 'teal' });
    openTip(5);
    const editor = present(previewOf('palette', 'custom').querySelector('[data-testid="custom-palette-editor"]'), 'custom editor');
    const before = structuredClone(useThemeStore.getState().customPalette);
    fireEvent.click(within(editor).getByRole('button', { name: t('settings.colors.applyPaste') }));
    expect(within(editor).queryByText(t('settings.colors.pasteNothing'))).toBeNull();
    expect(useThemeStore.getState().palette).toBe('custom');
    expect(useThemeStore.getState().customPalette).toEqual(before);
  });

  it('tip 5: the app icons Settings offers, each a card with its picture and name', () => {
    openTip(5);
    expect(groupSettings()).toEqual(['theme']);
    fireEvent.click(screen.getByRole('tab', { name: t('settings.icons.title') }));
    expect(groupSettings()).toEqual(['appIcon']);
    expect(optionsOf('appIcon').map((o) => o.dataset.value)).toEqual([...APP_ICON_NAMES]);
    for (const name of APP_ICON_NAMES) {
      const card = option('appIcon', name).closest('[data-testid="tip-card"]');
      expect(card.textContent, name).toContain(t(`settings.icons.${name}`));
      const img = present(card.querySelector('[data-testid="tip-preview"] img'), `${name} picture`);
      expect(img.getAttribute('src'), name).toBe(APP_ICONS[name]);
    }
    expect(screen.getByRole('tab', { name: t('settings.icons.title') }).getAttribute('aria-selected')).toBe('true');
    expect(option('appIcon', 'blue').getAttribute('aria-pressed')).toBe('true');
  });

  it('tip 5: a click on an icon switches it as Settings does, and a failed switch keeps the old one and says so', async () => {
    openTip(5);
    pick('appIcon', 'teal');
    await settle();
    expect(appIconApply).toHaveBeenCalledWith('teal');
    expect(S().appIcon).toBe('teal');
    expect(option('appIcon', 'teal').getAttribute('aria-pressed')).toBe('true');
    appIconApply.mockRejectedValueOnce(new Error('no'));
    pick('appIcon', 'red');
    await settle();
    expect(S().appIcon).toBe('teal');
    expect(present(screen.queryByRole('alert'), 'alert').textContent).toBe(t('settings.icons.error'));
    // Reset switches the icon back too.
    press('tip-reset');
    await settle();
    expect(appIconApply).toHaveBeenLastCalledWith('blue');
    expect(S().appIcon).toBe('blue');
  });

  it('tip 11: rows in one line or two, their density and preview lines', () => {
    openTip(11);
    const row = (setting, value) => mini(setting, value).querySelector('[data-testid="email-row"]');
    expect(row('emailListStyle', 'default').classList.contains('row-compact')).toBe(false);
    expect(row('emailListStyle', 'compact').classList.contains('row-compact')).toBe(true);
    expect(row('listDensity', 'compact').classList.contains('row-dense')).toBe(true);
    expect(mini('listPreviewLines', 0).querySelector('[data-testid="row-snippet"]')).toBeNull();
    expect(mini('listPreviewLines', 2).querySelector('[data-testid="row-snippet"]').style.WebkitLineClamp).toBe('2');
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

  it('tip 12: automatic backup is Premium, as on the Schedule page: a free user\'s pick waits for it', () => {
    useSettingsStore.setState({ billingProfile: null, backupGlobalEnabled: true });
    openTip(12);
    expect(present(option('backupSchedule', 'off')).getAttribute('aria-pressed')).toBe('true');
    // Not refused (round 3): remembered, and switched on only once billing reports Premium.
    fireEvent.click(option('backupSchedule', 'daily'));
    expect(useSettingsStore.getState().pendingBackupSchedule).toBe('daily');
    expect(useSettingsStore.getState().backupGlobalConfig.interval).not.toBe(undefined);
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

  it('tip 9: a reply to a reply keeps one "Re:" on the toast', () => {
    useMailStore.setState({ sortedEmails: [{ ...OWN[0], subject: 'Re: Quarterly numbers' }, ...OWN.slice(1)] });
    openTip(9);
    const text = previewOf('sendDelay', 15).querySelector('[data-testid="undo-send-sample"]').textContent;
    expect(text).toContain('Re: Quarterly numbers');
    expect(text).not.toMatch(/Re:\s*Re:/i);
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

  it('tip 6: picking a preset is the same as picking it in Settings, its buttons in the colours picked here', () => {
    openTip(6);
    pick('quickActionPalette', 'neutral');
    pick('quickActionPreset', 'gmail');
    expect(activeQuickActionPreset(S().quickActions)).toBe('gmail');
  });
});

describe('tip 11: three tabs, one section at a time', () => {
  const tab = (name) => present(screen.queryByRole('tab', { name }), name);
  const [ROWS, SPACING, PREVIEW] = ['Rows', 'Spacing', 'Message preview'];

  it('a tab strip, the app\'s tab bar, with Rows open and only its options', () => {
    openTip(11);
    const strip = present(document.querySelector('[role="tablist"]'), 'tablist');
    expect(strip.classList.contains('tab-bar')).toBe(true);
    expect(tabNames()).toEqual([ROWS, SPACING, PREVIEW]);
    expect(tab(ROWS).getAttribute('aria-selected')).toBe('true');
    expect(groupSettings()).toEqual(['emailListStyle']);
    expect(document.querySelectorAll('[data-testid="tip-option"]')).toHaveLength(2);
    const panel = present(document.querySelector('[role="tabpanel"]'), 'panel');
    expect(panel.querySelector('[data-testid="tip-group"]')).not.toBeNull();
  });

  it('each tab shows its own options, each with its full-width list sample', () => {
    openTip(11);
    fireEvent.click(tab(SPACING));
    expect(tab(SPACING).getAttribute('aria-selected')).toBe('true');
    expect(groupSettings()).toEqual(['listDensity']);
    fireEvent.click(tab(PREVIEW));
    expect(groupSettings()).toEqual(['listPreviewLines']);
    expect(document.querySelector('[role="tabpanel"]').textContent).toContain(t('tips.t11.linesIntro'));
    const values = [...document.querySelectorAll('[data-testid="tip-option"]')].map((o) => o.dataset.value);
    expect(values).toEqual(['0', '1', '2', '3']);
    for (const preview of previews()) {
      // The list at its own width beside the open email (round 3), so three lines of text fit.
      expect(preview.querySelector('[data-testid="mini-workspace"]').dataset.layout).toBe('beside');
    }
  });

  it('the arrow keys move between the tabs, as in Settings', () => {
    openTip(11);
    tab(ROWS).focus();
    fireEvent.keyDown(tab(ROWS), { key: 'ArrowRight' });
    expect(tab(SPACING).getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab(SPACING));
    expect(groupSettings()).toEqual(['listDensity']);
    fireEvent.keyDown(tab(SPACING), { key: 'End' });
    expect(groupSettings()).toEqual(['listPreviewLines']);
    fireEvent.keyDown(tab(PREVIEW), { key: 'ArrowRight' });
    expect(groupSettings()).toEqual(['emailListStyle']);
    fireEvent.keyDown(tab(ROWS), { key: 'ArrowLeft' });
    expect(groupSettings()).toEqual(['listPreviewLines']);
    expect([...document.querySelectorAll('[role="tab"]')].map((el) => el.tabIndex)).toEqual([-1, -1, 0]);
  });

  it('Reset puts all three back, the hidden tabs too, and says what was last picked', () => {
    openTip(11);
    pick('emailListStyle', 'default');
    pick('listDensity', 'compact');
    pick('listPreviewLines', '3');
    expect(screen.getByTestId('tip-applied').textContent).toContain(t('listPreview.three'));
    fireEvent.click(tab(ROWS));
    press('tip-reset');
    const initial = useSettingsStore.getInitialState();
    expect(S()).toMatchObject({ emailListStyle: initial.emailListStyle, listDensity: initial.listDensity, listPreviewLines: initial.listPreviewLines });
  });

  it('other tips keep their groups one under another', () => {
    openTip(7);
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(groupSettings()).toEqual(['swipeLeftAction', 'swipeRightAction']);
  });
});
