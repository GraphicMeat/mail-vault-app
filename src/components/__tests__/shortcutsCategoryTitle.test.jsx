// @vitest-environment jsdom
//
// The shortcuts list (the ? panel and Settings > Shortcuts) titled its last
// group with a hard-coded "UI" in every language. It reads the catalog now.
import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { setLocale, t } from '../../i18n/index.js';
import { ShortcutsModal } from '../ShortcutsModal';
import { ShortcutsSettings } from '../settings/ShortcutsSettings';
import { useSettingsStore } from '../../stores/settingsStore';

afterEach(async () => {
  cleanup();
  await act(async () => { await setLocale('en'); });
});

describe('the shortcuts group for the app itself', () => {
  it('has a translated title in the ? panel', async () => {
    await act(async () => { await setLocale('de'); });
    render(<ShortcutsModal onClose={() => {}} />);
    expect(screen.queryByText('UI')).toBeNull();
    expect(screen.getByText(t('settings.shortcuts.interface'))).toBeTruthy();
    expect(t('settings.shortcuts.interface')).not.toBe('settings.shortcuts.interface');
  });

  it('has the same translated title in Settings', async () => {
    await act(async () => { await setLocale('de'); });
    useSettingsStore.setState({ keyboardShortcutsEnabled: true });
    render(<ShortcutsSettings />);
    expect(screen.queryByText('UI')).toBeNull();
    expect(screen.getAllByText(t('settings.shortcuts.interface')).length).toBeGreaterThan(0);
  });
});
