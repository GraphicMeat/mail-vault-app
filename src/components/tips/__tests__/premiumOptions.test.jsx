// @vitest-environment jsdom
//
// Premium options in a lesson: an option may declare `premium: true`. For a person without Premium
// its card carries a small "Premium" badge, and a lesson with at least one such option says
// "Premium feature" at the top and shows the plans under the options (not in the App Store build,
// which sells through the store). A Premium user sees no badge on an option, no plans and no nudge.
// A lesson with no Premium option never shows the plans. Lesson 12 keeps its remembered schedule.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

const flags = vi.hoisted(() => ({ appstore: false }));
vi.mock('../../../utils/buildFlags', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, get IS_APPSTORE_BUILD() { return flags.appstore; }, storeSells: () => flags.appstore };
});
vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));
vi.mock('../../../services/billingApi', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchPricing: vi.fn().mockRejectedValue(new Error('offline')),
}));
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { TIPS } = await import('../../../data/tips.js');
const { SettingTip } = await import('../SettingTip');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const FREE = null;

// A lesson with one Premium option among plain ones (plain choices, no samples), and no tip-level
// `premium`: the option flag alone decides.
const ONE_PREMIUM = {
  n: 90, id: 'one-premium', titleKey: 'tips.t11.title', introKey: 'tips.t11.intro',
  groups: [{
    setting: 'listPreviewLines',
    options: [
      { value: 0, labelKey: 'listPreview.off' },
      { value: 1, labelKey: 'listPreview.one' },
      { value: 3, labelKey: 'listPreview.three', premium: true },
    ],
  }],
};
// The same lesson with no Premium option.
const NO_PREMIUM = {
  ...ONE_PREMIUM, n: 91, id: 'no-premium',
  groups: [{ ...ONE_PREMIUM.groups[0], options: ONE_PREMIUM.groups[0].options.map(({ premium, ...rest }) => rest) }],
};

const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const option = (setting, value) => document.querySelector(`[data-testid="tip-option"][data-setting="${setting}"][data-value="${value}"]`);
const badgeOn = (setting, value) => present(option(setting, value), `${setting}=${value}`).querySelector('[data-testid="tip-option-premium"]');
const optionBadges = () => document.querySelectorAll('[data-testid="tip-option-premium"]');
const plans = () => screen.queryByTestId('tip-premium-plans');
const topLine = () => screen.queryByTestId('tip-premium-badge');

function show(tip, onOpenSettings = vi.fn()) {
  return render(<SettingTip tip={tip} onOpenSettings={onOpenSettings} />);
}

beforeEach(async () => {
  flags.appstore = false;
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null });
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: [], emails: [], localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }], selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(() => { cleanup(); });

describe('a lesson with one Premium option', () => {
  it('shows a free user the badge on that option only, the top line and the plans', () => {
    useSettingsStore.setState({ billingProfile: FREE });
    const onOpenSettings = vi.fn();
    show(ONE_PREMIUM, onOpenSettings);
    const badge = present(badgeOn('listPreviewLines', 3), 'badge on the Premium option');
    expect(badge.textContent).toBe(t('common.premium'));
    expect(badgeOn('listPreviewLines', 0)).toBeNull();
    expect(badgeOn('listPreviewLines', 1)).toBeNull();
    expect(optionBadges()).toHaveLength(1);
    expect(present(topLine(), 'top line').textContent).toContain(t('tips.premiumFeature'));
    const block = present(plans(), 'plans');
    expect(within(block).getByText(t('tips.premiumPlansIntro'))).toBeTruthy();
    const offer = present(within(block).queryByTestId('lifecycle-offer'), 'offer');
    fireEvent.click(within(offer).getByTestId('lifecycle-plan-yearly'));
    expect(S().billingPlanChoice).toBe('yearly');
    expect(onOpenSettings).toHaveBeenCalledWith({ tab: 'billing' });
  });

  it('shows a Premium user no badge on the option, no plans and no nudge', () => {
    show(ONE_PREMIUM);
    expect(present(option('listPreviewLines', 3), 'option')).toBeTruthy();
    expect(optionBadges()).toHaveLength(0);
    expect(plans()).toBeNull();
    expect(screen.queryByTestId('lifecycle-offer')).toBeNull();
    expect(screen.queryByTestId('tip-premium-nudge')).toBeNull();
    expect(screen.queryByTestId('tip-see-premium')).toBeNull();
  });

  it('keeps the plans out of the App Store build, which sells through the store', () => {
    flags.appstore = true;
    useSettingsStore.setState({ billingProfile: FREE });
    const onOpenSettings = vi.fn();
    show(ONE_PREMIUM, onOpenSettings);
    expect(present(badgeOn('listPreviewLines', 3), 'badge')).toBeTruthy();
    expect(plans()).toBeNull();
    // Its way to Premium is Billing.
    const see = screen.getAllByTestId('tip-see-premium');
    expect(see).toHaveLength(1);
    fireEvent.click(see[0]);
    expect(onOpenSettings).toHaveBeenCalledWith({ tab: 'billing' });
    cleanup();
    // Lesson 12 keeps its one See Premium, in its nudge.
    show(TIPS[11]);
    expect(plans()).toBeNull();
    expect(screen.getAllByTestId('tip-see-premium')).toHaveLength(1);
    expect(within(screen.getByTestId('tip-premium-nudge')).queryByTestId('tip-see-premium')).not.toBeNull();
  });
});

describe('a lesson with no Premium option', () => {
  it('never shows the plans, the top line or a badge, to a free user either', () => {
    useSettingsStore.setState({ billingProfile: FREE });
    show(NO_PREMIUM);
    expect(plans()).toBeNull();
    expect(topLine()).toBeNull();
    expect(optionBadges()).toHaveLength(0);
  });

  it('no registry lesson without a Premium option shows the plans to a free user', () => {
    useSettingsStore.setState({ billingProfile: FREE });
    const plain = TIPS.filter((tip) => tip.groups && !tip.groups.some((g) => g.options?.some((o) => o.premium)));
    expect(plain.length).toBeGreaterThan(0);
    for (const tip of plain) {
      show(tip);
      expect(plans(), `lesson ${tip.n}`).toBeNull();
      expect(topLine(), `lesson ${tip.n}`).toBeNull();
      cleanup();
    }
  });
});

describe('lesson 12 through the option flags', () => {
  const tip12 = () => TIPS[11];

  it('declares its schedules Premium, and Off free', () => {
    const premium = Object.fromEntries(tip12().groups[0].options.map((o) => [o.value, !!o.premium]));
    expect(premium).toEqual({ off: false, daily: true, weekly: true, hourly: true });
  });

  it('a free user sees the badge on each schedule, the plans, and a pick still waits for Premium', () => {
    useSettingsStore.setState({ billingProfile: FREE });
    show(tip12());
    for (const value of ['daily', 'weekly', 'hourly']) expect(badgeOn('backupSchedule', value), value).not.toBeNull();
    expect(badgeOn('backupSchedule', 'off')).toBeNull();
    expect(present(topLine(), 'top line')).toBeTruthy();
    expect(within(present(plans(), 'plans')).getByText(t('tips.t12.plansIntro'))).toBeTruthy();
    fireEvent.click(option('backupSchedule', 'weekly'));
    expect(S()).toMatchObject({ pendingBackupSchedule: 'weekly', backupGlobalEnabled: false });
    expect(present(screen.queryByTestId('tip-pending-schedule'), 'pending line').textContent).toBe(t('tips.t12.pending'));
    expect(screen.queryByTestId('tip-applied')).toBeNull();
  });

  it('a Premium user sees no badge on a schedule, no plans and no nudge', () => {
    show(tip12());
    expect(optionBadges()).toHaveLength(0);
    expect(plans()).toBeNull();
    expect(screen.queryByTestId('tip-premium-nudge')).toBeNull();
  });
});
