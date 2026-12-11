// @vitest-environment jsdom
//
// Tip 12 sells Premium in place: a free user picks a backup schedule there, the
// app remembers it (`pendingBackupSchedule`), and when billing reports Premium
// (whichever path brings the profile) it switches that schedule on once.
import { beforeEach, describe, expect, it } from 'vitest';

const { useSettingsStore } = await import('../settingsStore');
const { TIP_SETTINGS } = await import('../../components/tips/tipSettings');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };

beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: null });
});

describe('a backup schedule picked before Premium', () => {
  it('is remembered, not switched on, for a free user', () => {
    TIP_SETTINGS.backupSchedule.write('weekly');
    expect(S().pendingBackupSchedule).toBe('weekly');
    expect(S().backupGlobalEnabled).toBe(false);
    expect(TIP_SETTINGS.backupSchedule.read(S())).toBe('weekly');
    TIP_SETTINGS.backupSchedule.write('off');
    expect(S().pendingBackupSchedule).toBeNull();
    expect(TIP_SETTINGS.backupSchedule.read(S())).toBe('off');
  });

  it('is switched on when billing reports Premium, then forgotten', () => {
    TIP_SETTINGS.backupSchedule.write('hourly');
    S().setBillingProfile(PREMIUM);
    expect(S().backupGlobalEnabled).toBe(true);
    expect(S().backupGlobalConfig.interval).toBe('hourly');
    expect(S().pendingBackupSchedule).toBeNull();
  });

  it('is switched on by a profile written straight into the store too (the address sign-in refresh)', () => {
    TIP_SETTINGS.backupSchedule.write('daily');
    useSettingsStore.setState({ billingProfile: PREMIUM, billingLastChecked: Date.now() });
    expect(S()).toMatchObject({ backupGlobalEnabled: true, pendingBackupSchedule: null });
    expect(S().backupGlobalConfig.interval).toBe('daily');
  });

  it('applies once: a schedule turned off later stays off through the next billing refresh', () => {
    TIP_SETTINGS.backupSchedule.write('weekly');
    S().setBillingProfile(PREMIUM);
    S().setBackupGlobalEnabled(false);
    S().setBillingProfile({ ...PREMIUM });
    expect(S().backupGlobalEnabled).toBe(false);
  });

  it('a Premium flip with nothing picked changes no backup setting', () => {
    const before = { enabled: S().backupGlobalEnabled, config: S().backupGlobalConfig };
    S().setBillingProfile(PREMIUM);
    expect(S().backupGlobalEnabled).toBe(before.enabled);
    expect(S().backupGlobalConfig).toEqual(before.config);
  });

  it('a profile without Premium leaves it waiting', () => {
    TIP_SETTINGS.backupSchedule.write('weekly');
    S().setBillingProfile({ hasSubscription: false, status: 'canceled' });
    expect(S().pendingBackupSchedule).toBe('weekly');
    expect(S().backupGlobalEnabled).toBe(false);
  });

  it('Reset forgets it', () => {
    TIP_SETTINGS.backupSchedule.write('weekly');
    TIP_SETTINGS.backupSchedule.reset();
    expect(S().pendingBackupSchedule).toBeNull();
  });
});
