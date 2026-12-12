// @vitest-environment jsdom
//
// A lesson's link into Settings ("More like this in Settings", an explainer's Settings button)
// lands on the setting the lesson is about exactly as a Settings search result does: its page
// and section open, the row is scrolled to the middle, briefly highlighted
// (`settings-search-target`), and focus is on its control. An Advanced-only target still opens
// in Advanced for that visit (lessonSettingsRequest), and lands there too.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';

// Quick actions' samples (lesson 6's page) read the cached inbox: none here.
vi.mock('../../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {}, getEmailHeadersPartial: async () => null, getStorageUsage: async () => null }));
vi.mock('../../../services/searchIndex', async importOriginal => ({
  ...(await importOriginal()),
  status: () => Promise.resolve({ available: true, state: 'indexing', indexed: 12, total: 40, sizeBytes: 2048, complete: false }),
  rebuild: () => Promise.resolve(),
  destroy: () => Promise.resolve({ ok: true }),
  onProgress: () => Promise.resolve(() => {}),
  onDaemonReconnected: () => Promise.resolve(() => {}),
}));
vi.mock('../BackupAccountCard', () => ({
  default: React.forwardRef(function StubCard({ account }, ref) {
    return <div ref={ref} data-testid="backup-account-card" data-account-id={account.id} />;
  }),
}));

const { SettingsPage, settingSearchGroups } = await import('../../SettingsPage');
const { lessonSettingsRequest } = await import('../settingsManifest');
const { useSettingsWindow } = await import('../../../hooks/useSettingsWindow');
const { useMailStore } = await import('../../../stores/mailStore');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { TIPS } = await import('../../../data/tips.js');
const { t } = await import('../../../i18n/index.js');

const ACCOUNT = { id: 'studio', name: 'Studio', email: 'studio@example.test', password: 'saved', imapHost: 'imap.example.test' };
const PREMIUM = { premiumAccess: true, clientAccessGranted: true, hasSubscription: true, status: 'active' };

// Every Settings link a lesson has: "More like this" (`settingsAt`) and an explainer's Settings button.
const LINKS = TIPS.flatMap(tip => [
  ...(tip.settingsAt ? [[tip.n, tip.settingsAt]] : []),
  ...(tip.actions || []).filter(action => action.kind === 'settings').map(action => [tip.n, action.at]),
]);
// The setting each lesson lands on. 21 (Templates: its fields live in the editor a new template
// opens) and 25 (Network activity: a log, no setting) open their page, as before.
const EXPECTED = {
  2: 'workspace.sidebarFolders', 3: 'workspace.readingPane', 4: 'settings.appearance.threadMode',
  5: 'settings.appearance.theme', 6: 'quickActions.presets', 7: 'settings.behavior.swipe.title',
  8: 'settings.behavior.markEmailsRead', 9: 'settings.behavior.sendDelay', 10: 'settings.notifications.enableDesktopNotifications',
  11: 'workspace.messageRows', 12: 'settings.backup.schedule.automaticBackup', 13: 'settings.behavior.whenAnEmailIsDeleted',
  14: 'settings.shortcuts.enableKeyboardShortcuts', 17: 'settings.searchIndex.attachments', 19: 'workspace.sidebarItems',
  22: 'workspace.groupRows', 23: 'unsubscribe.subscriptions', 24: 'settings.security.clickConfirmation',
};
const PAGE_ONLY = [21, 25];

let scrolled;
let settingsSnapshot;
let mailSnapshot;
beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function (options) { scrolled.push({ el: this, options }); });
  vi.stubGlobal('matchMedia', vi.fn(query => ({
    matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  })));
  settingsSnapshot = useSettingsStore.getState();
  mailSnapshot = useMailStore.getState();
  useMailStore.setState({ accounts: [ACCOUNT], activeAccountId: 'studio' });
  useSettingsStore.setState({
    settingsAdvanced: false,
    premiumPricing: { monthly: 400, yearly: 2500, currency: 'eur', fetchedAt: Date.now() },
  });
});
afterEach(() => {
  cleanup();
  delete Element.prototype.scrollIntoView;
  delete document.body.dataset.auxiliaryWindow;
  vi.unstubAllGlobals();
  useSettingsStore.setState(settingsSnapshot, true);
  useMailStore.setState(mailSnapshot, true);
});

/** The element shows the label as text, or carries it as a control's name. */
const hasLabel = (el, label) => el.textContent.includes(label)
  || [el, ...el.querySelectorAll('[aria-label]')].some(node => node.getAttribute('aria-label') === label);
const scrolledTo = label => scrolled.find(({ el }) => hasLabel(el, label));

/** Settings as App.jsx opens it for a lesson's link (a Regular person's request). */
function openFromLesson(at) {
  const request = lessonSettingsRequest(at, false);
  return render(<SettingsPage onClose={() => {}} initialTab={request.tab} initialSection={request.section}
    initialSessionAdvanced={!!request.sessionAdvanced} initialLabelKey={request.labelKey} />);
}

async function expectLanded(labelKey) {
  const label = t(labelKey);
  await waitFor(() => expect(scrolledTo(label), `no landing on "${label}"`).toBeTruthy());
  const { el, options } = scrolledTo(label);
  expect(options).toEqual({ block: 'center', behavior: 'smooth' });
  expect(el.classList.contains('settings-search-target')).toBe(true);
  expect(screen.getByTestId('settings-content').contains(el)).toBe(true);
  await waitFor(() => expect(el.contains(document.activeElement), 'focus on the setting\'s control').toBe(true));
  return el;
}

describe('the lesson registry names the setting each link lands on', () => {
  it('gives every lesson link a search destination on its own page and section, but 21 and 25', () => {
    const got = Object.fromEntries(LINKS.filter(([, at]) => at.labelKey).map(([n, at]) => [n, at.labelKey]));
    expect(got).toEqual(EXPECTED);
    expect(LINKS.filter(([, at]) => !at.labelKey).map(([n]) => n)).toEqual(PAGE_ONLY);
    for (const [n, at] of LINKS.filter(([, link]) => link.labelKey)) {
      const home = settingSearchGroups.find(group => group.id === at.tab && (group.section || null) === (at.section || null)
        && group.settings.some(([key]) => key === at.labelKey));
      expect(home, `lesson ${n}: ${at.labelKey} is not a search destination on ${at.tab}/${at.section || ''}`).toBeTruthy();
    }
  });

  it('sends lessons 19 and 22 to Appearance > Sidebar, where their options live', () => {
    expect(TIPS[18].settingsAt).toEqual({ tab: 'appearance', section: 'sidebar', labelKey: 'workspace.sidebarItems' });
    expect(TIPS[21].settingsAt).toEqual({ tab: 'appearance', section: 'sidebar', labelKey: 'workspace.groupRows' });
  });

  it('sends lesson 13 to Mail preferences > Behavior, on what opens after a delete', () => {
    expect(TIPS[12].settingsAt).toEqual({ tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.whenAnEmailIsDeleted' });
    expect(lessonSettingsRequest(TIPS[12].settingsAt, false)).toEqual({ ...TIPS[12].settingsAt, sessionAdvanced: true });
  });
});

describe('a Settings request carries the setting to land on', () => {
  it('keeps the label key on the request it opens', () => {
    const { result } = renderHook(() => useSettingsWindow());
    act(() => result.current.openSettings({ tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.whenAnEmailIsDeleted', sessionAdvanced: true }));
    expect(result.current.request).toMatchObject({ tab: 'mail-preferences', section: 'behavior',
      labelKey: 'settings.behavior.whenAnEmailIsDeleted', sessionAdvanced: true });
    act(() => result.current.openSettings({ tab: 'billing' }));
    expect(result.current.request.labelKey).toBeNull();
  });
});

describe('a lesson link lands on its setting as a search result does', () => {
  it('lesson 13 focuses the after-delete choice, in Advanced for that visit', async () => {
    openFromLesson(TIPS[12].settingsAt);
    const row = await expectLanded('settings.behavior.whenAnEmailIsDeleted');
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: t('settings.behavior.whenAnEmailIsDeleted') }));
    expect(row.contains(document.activeElement)).toBe(true);
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
  });

  it('lands the same way in a Settings window of its own', async () => {
    document.body.dataset.auxiliaryWindow = 'settings';
    openFromLesson(TIPS[12].settingsAt);
    await expectLanded('settings.behavior.whenAnEmailIsDeleted');
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: t('settings.behavior.whenAnEmailIsDeleted') }));
  });

  for (const [plan, billingProfile] of [['Premium', PREMIUM], ['free', null]]) {
    it.each(LINKS.filter(([, at]) => at.labelKey))(`${plan}: lesson %i lands on its setting`, async (n, at) => {
      useSettingsStore.setState({ billingProfile });
      openFromLesson(at);
      await expectLanded(at.labelKey);
    });
  }

  // A row with no control it can take (a free user's automatic-backup switch is off and disabled; a
  // section heading such as Subscriptions holds none) takes focus itself, as a search result does.
  it('free: lesson 12 focuses the automatic-backup row itself, its switch being off for a free user', async () => {
    useSettingsStore.setState({ billingProfile: null });
    const at = TIPS[11].settingsAt;
    openFromLesson(at);
    const row = await expectLanded(at.labelKey);
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute('tabindex')).toBe('-1');
    const toggle = row.querySelector('[role="switch"], button[disabled]');
    expect(toggle, 'the disabled switch').toBeTruthy();
    expect(document.activeElement).not.toBe(toggle);
  });

  it('lesson 23 lands on Subscriptions and focuses it, though it holds no control', async () => {
    const at = TIPS[22].actions.find(action => action.kind === 'settings').at;
    openFromLesson(at);
    const row = await expectLanded(at.labelKey);
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute('tabindex')).toBe('-1');
  });

  it('opens without a landing when nothing is asked for', async () => {
    render(<SettingsPage onClose={() => {}} initialTab="mail-preferences" initialSection="behavior" initialSessionAdvanced />);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
    expect(document.querySelector('.settings-search-target')).toBeNull();
  });
});
