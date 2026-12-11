// @vitest-environment jsdom
//
// Settings > Mail has a "Daily tips" switch, in Regular and in Advanced, and
// search finds it. The phone has no tips, so it is a desktop-only setting.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setLocale } from '../../../i18n/index.js';

vi.mock('../DefaultMailApp', () => ({ DefaultMailApp: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { BehaviorSettings } = await import('../BehaviorSettings');
const { RegularMail } = await import('../regular/RegularSettings');
const { RegularMailView } = await import('../views/RegularViews');
const { settingSearchGroups, MOBILE_SETTINGS, REGULAR_SETTINGS, onPhone } = await import('../settingsManifest');

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
});
afterEach(cleanup);

const toggle = () => screen.getByTestId('tips-setting-toggle');

describe('the Daily tips switch', () => {
  it('is in Advanced Mail and turns the tips off and on', () => {
    render(<BehaviorSettings />);
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle());
    expect(useSettingsStore.getState().tipMessages).toBe(false);
    fireEvent.click(toggle());
    expect(useSettingsStore.getState().tipMessages).toBe(true);
  });

  it('is in Regular Mail too', () => {
    render(<RegularMail onEnableAdvanced={() => {}} />);
    fireEvent.click(toggle());
    expect(useSettingsStore.getState().tipMessages).toBe(false);
  });

  it('reads off once the quiz is done, and on again starts the tips again', () => {
    useSettingsStore.setState({ tipsDone: true });
    render(<BehaviorSettings />);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle());
    expect(useSettingsStore.getState()).toMatchObject({ tipMessages: true, tipsDone: false });
  });

  it('turned on where accounts are already set up, starts the tips so tip 1 comes tomorrow', () => {
    useMailStore.setState({ accounts: [{ id: 'acct-1', email: 'ann@example.com' }] });
    useSettingsStore.setState({ tipMessages: false, tipsStartedAt: null });
    render(<BehaviorSettings />);
    const before = Date.now();
    fireEvent.click(toggle());
    expect(useSettingsStore.getState().tipMessages).toBe(true);
    expect(useSettingsStore.getState().tipsStartedAt).toBeGreaterThanOrEqual(before);
  });

  it('turned on with no account yet leaves the start to the first account', () => {
    useMailStore.setState({ accounts: [] });
    useSettingsStore.setState({ tipMessages: false, tipsStartedAt: null });
    render(<BehaviorSettings />);
    fireEvent.click(toggle());
    expect(useSettingsStore.getState()).toMatchObject({ tipMessages: true, tipsStartedAt: null });
  });

  it('turned on again keeps the day the tips first started', () => {
    useMailStore.setState({ accounts: [{ id: 'acct-1', email: 'ann@example.com' }] });
    useSettingsStore.setState({ tipMessages: false, tipsStartedAt: 123 });
    render(<BehaviorSettings />);
    fireEvent.click(toggle());
    expect(useSettingsStore.getState().tipsStartedAt).toBe(123);
  });

  it('is not on the phone\'s Regular Mail', () => {
    render(<RegularMailView notifications={{ label: 'n', on: true, onChange: () => {} }} sendDelay={0} onSendDelay={() => {}} />);
    expect(screen.queryByTestId('tips-setting-toggle')).toBeNull();
  });

  it('is found by search on the Mail page, shown in Regular, and kept off the phone', () => {
    const group = settingSearchGroups.find(g => g.id === 'mail-preferences' && g.settings.some(([key]) => key === 'tips.setting.label'));
    expect(group?.section).toBe('behavior');
    expect(REGULAR_SETTINGS.has('tips.setting.label')).toBe(true);
    expect(MOBILE_SETTINGS['tips.setting.label']).toBeTruthy();
    expect(onPhone(MOBILE_SETTINGS['tips.setting.label'])).toBe(false);
  });
});
