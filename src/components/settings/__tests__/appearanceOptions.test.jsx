// @vitest-environment jsdom
// Every option of every Appearance tab, read from the page itself, so a new one is covered the day
// it is added: choosing it saves it and the control says so. What each draws in the app is
// prototypes/desktop/qa/appearance.mjs. Quick actions has its own tests.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppearanceSettings } from '../AppearanceSettings';
import { APPEARANCE_SECTIONS } from '../views/AppearanceView';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useThemeStore } from '../../../stores/themeStore';

vi.mock('../QuickActionsSettings', () => ({ QuickActionsSettings: () => null }));
// The system draws the app icon; its own test (AppIconSettings) has a system to ask.
vi.mock('../../../utils/menuBar', async (original) => ({ ...(await original()), IS_LINUX: true }));
vi.mock('../AppIconSettings', () => ({ AppIconSettings: () => null }));

const KEYS = {
  colors: ['emailViewerTheme', 'palette', 'themeMode'],
  text: ['appFont', 'textScale'],
  window: ['layoutMode', 'showMenuBar', 'sidebarStyle', 'viewStyle'],
  sidebar: ['folderIconStyle', 'sidebarAccounts', 'sidebarBackupStatusLocation', 'sidebarDensity', 'sidebarFolders', 'sidebarFooter',
    'sidebarGroupStyle', 'sidebarHidden', 'sidebarProgressAt', 'sidebarShortcutsAt', 'viewCountMode', 'viewFolderMode'],
  'message-list': ['accountRowMarks', 'emailListStyle', 'listDensity', 'listPreviewLines'],
  reading: ['actionButtonDisplay', 'emailRowHighlight', 'signatureDisplay', 'threadMode', 'threadSortOrder'],
  'date-time': ['customDateFormat', 'dateFormat', 'timeFormat'],
};

const state = () => ({ ...useSettingsStore.getState(), ...useThemeStore.getState() });
const settingsStart = useSettingsStore.getState();
const themeStart = useThemeStore.getState();

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  useSettingsStore.setState(settingsStart, true);
  useThemeStore.setState(themeStart, true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('lists the tabs this test walks', () => {
  expect([...Object.keys(KEYS), 'quick-actions'].sort()).toEqual(APPEARANCE_SECTIONS.map((section) => section.id).sort());
});

it.each(Object.entries(KEYS))('saves every option on the %s tab', (section, keys) => {
  const { container } = render(<AppearanceSettings initialSection={section} />);
  const changed = new Set();
  const choose = (what, act) => {
    const before = state();
    act();
    const after = state();
    const now = Object.keys(KEYS).flatMap((id) => KEYS[id]).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    expect(now, what).not.toEqual([]);
    now.forEach((key) => changed.add(key));
  };

  // Everything on first: a switch can reveal a choice (where the download progress sits).
  const switches = () => screen.queryAllByRole('switch');
  for (let i = 0; i < switches().length; i += 1) if (switches()[i].getAttribute('aria-checked') === 'false') fireEvent.click(switches()[i]);

  const options = (group) => [...group.querySelectorAll('[aria-pressed], [role="radio"], input[type="radio"]')];
  const on = (option) => option.checked === true || [option.getAttribute('aria-pressed'), option.getAttribute('aria-checked')].includes('true');
  const groups = () => [...container.querySelectorAll('[role="group"], [role="radiogroup"], fieldset')]
    .filter((group) => options(group).length > 1 && !group.querySelector('[role="group"], [role="radiogroup"], fieldset'));
  // One font list in two groups: a click in one leaves the other with nothing chosen.
  for (let g = 0; g < groups().length; g += 1) {
    const name = (option) => option.getAttribute('aria-label') || option.textContent;
    fireEvent.click(options(groups()[g]).findLast((option) => !on(option)));
    for (let i = 0; i < options(groups()[g]).length; i += 1) {
      const option = () => options(groups()[g])[i];
      if (option().disabled) throw new Error(`${name(option())} is off`);
      if (on(option())) fireEvent.click(options(groups()[g])[i ? 0 : 1]);
      choose(name(option()), () => fireEvent.click(option()));
      expect(on(option()), name(option())).toBe(true);
    }
    // Back to the first, which every other row works with (the switcher turns two folder modes off).
    fireEvent.click(options(groups()[g])[0]);
  }

  for (let i = 0; i < switches().length; i += 1) {
    const before = switches()[i].getAttribute('aria-checked');
    choose(switches()[i].getAttribute('aria-label') || switches()[i].dataset.testid, () => fireEvent.click(switches()[i]));
    expect(switches()[i].getAttribute('aria-checked')).not.toBe(before);
    fireEvent.click(switches()[i]);
  }

  const selects = () => [...container.querySelectorAll('select')];
  for (let i = 0; i < selects().length; i += 1) {
    const values = [...selects()[i].options].map((option) => option.value);
    fireEvent.change(selects()[i], { target: { value: values.at(-1) } });
    for (const value of values) {
      choose(value, () => fireEvent.change(selects()[i], { target: { value } }));
      expect(selects()[i].value).toBe(value);
    }
  }
  const text = container.querySelector('input[type="text"]');
  if (section === 'date-time') choose('custom date', () => fireEvent.change(text, { target: { value: 'dd.MM.yy' } }));

  expect([...changed].sort()).toEqual(keys);
});

it('leaves out what a phone cannot do: Smart folders and the light a pointer turns on', () => {
  vi.stubEnv('ARIA_PHONE', 'true');
  try {
    render(<AppearanceSettings initialSection="message-list" />);
    expect(screen.getByTestId('account-row-mark-tint')).toBeTruthy();
    expect(screen.queryByTestId('account-row-mark-sidebar')).toBeNull();
    cleanup();
    render(<AppearanceSettings initialSection="sidebar" />);
    expect(screen.getByRole('button', { name: 'Account tree' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Smart' })).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});
