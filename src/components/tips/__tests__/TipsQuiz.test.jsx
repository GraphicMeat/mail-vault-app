// @vitest-environment jsdom
//
// "Set it all up now": six questions, one a screen, applied together at the
// end. The summary lists what changed with one Reset all, and finishing ends
// the tips. Under the answers, one live sample shows the answer pointed at
// (or focused), else the one picked: the tips' own samples, of the person's
// own mail.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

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
const { TipsQuiz } = await import('../TipsQuiz');

const pick = (value) => fireEvent.click(document.querySelector(`[data-testid="quiz-choice"][data-value="${value}"]`));
const next = () => fireEvent.click(screen.getByTestId('quiz-next'));
const question = () => screen.getByTestId('quiz-question').dataset.question;

function answerAll(answers) {
  for (const value of answers) { pick(value); next(); }
}

const settings = () => {
  const s = useSettingsStore.getState();
  return {
    sidebarFolders: s.sidebarFolders, layoutMode: s.layoutMode, threadMode: s.threadMode,
    swipeLeftAction: s.swipeLeftAction, swipeRightAction: s.swipeRightAction, markAsReadMode: s.markAsReadMode,
    markAsReadDelay: s.markAsReadDelay, notifications: s.notificationSettings.enabled, quickActions: s.quickActions,
    theme: useThemeStore.getState().theme,
  };
};

const mail = (uid, extra = {}) => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@example.com>`,
  subject: `Subject ${uid}`, from: { name: `Sender ${uid}`, address: `s${uid}@example.com` },
  date: new Date(Date.UTC(2026, 11, 1, 20 - uid)).toISOString(), flags: ['\\Seen'],
  isArchived: false, source: 'server', ...extra,
});
const OWN = [
  mail(1, { subject: 'Lunch with Joanna Kim', from: { name: 'Joanna Kim', address: 'jk@example.com' }, snippet: 'See you at noon' }),
  mail(2, { subject: 'Invoice 114', from: { name: 'Ravi Mehta', address: 'ravi@example.com' } }),
  mail(3, { subject: 'Weekend plans', from: { name: 'Mara Lind', address: 'mara@example.com' } }),
];

let onClose;
beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useThemeStore.setState({ theme: 'dark', themeMode: 'dark' });
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: OWN, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' }, { path: 'Clients', name: 'Clients' }],
    selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
  onClose = vi.fn();
  render(<TipsQuiz onClose={onClose} />);
});
afterEach(cleanup);

describe('TipsQuiz', () => {
  it('asks six questions, one a screen, with progress, Back and Next', () => {
    expect(screen.getByTestId('quiz-art')).toBeTruthy();
    expect(screen.getByTestId('quiz-step').textContent).toBe(t('tips.quiz.step', { n: 1, total: 6 }));
    expect(document.querySelectorAll('[data-testid="quiz-progress"] [data-done="true"]')).toHaveLength(1);
    const seen = [];
    for (let i = 0; i < 6; i++) { seen.push(question()); if (i < 5) next(); }
    expect(seen).toEqual(['folders', 'from', 'reading', 'colors', 'read', 'notify']);
    fireEvent.click(screen.getByTestId('quiz-back'));
    expect(question()).toBe('read');
  });

  it('changes nothing before Finish', () => {
    const before = settings();
    pick('tree'); next(); pick('gmail');
    expect(settings()).toEqual(before);
    expect(useSettingsStore.getState().tipsDone).toBe(false);
  });

  it('applies every answer at Finish, ends the tips and lists what changed', () => {
    answerAll(['shared', 'gmail', 'two-column', 'light', 'manual', 'off']);
    const s = settings();
    expect(s).toMatchObject({
      sidebarFolders: 'shared', layoutMode: 'two-column', threadMode: 'grouped', swipeLeftAction: 'archive',
      markAsReadMode: 'manual', notifications: false, theme: 'light',
    });
    expect(activeQuickActionPreset(s.quickActions)).toBe('gmail');
    expect(useSettingsStore.getState().tipsDone).toBe(true);
    expect(screen.getByTestId('quiz-done-art')).toBeTruthy();
    expect(screen.getAllByTestId('quiz-change')).toHaveLength(6);
  });

  it('Reset all puts back every value from before the quiz', () => {
    const before = settings();
    answerAll(['tree', 'outlook', 'two-column', 'light', 'auto', 'off']);
    expect(settings()).not.toEqual(before);
    fireEvent.click(screen.getByTestId('quiz-reset-all'));
    expect(settings()).toEqual(before);
  });

  it('after Reset all says the answers were undone', () => {
    answerAll(['shared', 'gmail', 'two-column', 'light', 'manual', 'off']);
    fireEvent.click(screen.getByTestId('quiz-reset-all'));
    const summary = screen.getByTestId('quiz-summary').textContent;
    expect(summary).toContain(t('tips.quiz.resetDone'));
    expect(summary).not.toContain(t('tips.quiz.done.nothing'));
    expect(screen.queryAllByTestId('quiz-change')).toHaveLength(0);
  });

  it('keeps a custom marking-read delay, and lists nothing it did not change', () => {
    cleanup();
    useSettingsStore.setState({ markAsReadMode: 'delay', markAsReadDelay: 5 });
    render(<TipsQuiz onClose={onClose} />);
    answerAll(['tabs', 'other', 'three-column', 'dark', 'delay', 'on']);
    expect(useSettingsStore.getState()).toMatchObject({ markAsReadMode: 'delay', markAsReadDelay: 5 });
    expect(screen.queryAllByTestId('quiz-change')).toHaveLength(0);
  });

  it('a delay picked over another mode starts at 3 seconds', () => {
    cleanup();
    useSettingsStore.setState({ markAsReadMode: 'manual', markAsReadDelay: 7 });
    render(<TipsQuiz onClose={onClose} />);
    answerAll(['tabs', 'other', 'three-column', 'dark', 'delay', 'on']);
    expect(useSettingsStore.getState()).toMatchObject({ markAsReadMode: 'delay', markAsReadDelay: 3 });
    expect(screen.getAllByTestId('quiz-change')).toHaveLength(1);
  });

  it('offers Tree switched off while the account switcher is on, as Settings does', () => {
    cleanup();
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'tabs' });
    render(<TipsQuiz onClose={onClose} />);
    const tree = document.querySelector('[data-testid="quiz-choice"][data-value="tree"]');
    expect(tree.disabled).toBe(true);
    expect(tree.textContent).toContain(t('workspace.sidebarFoldersNeedsList'));
    expect(tree.textContent).not.toContain(t('tips.t2.treeHint'));
    pick('tree');
    expect(tree.getAttribute('aria-pressed')).toBe('false');
  });

  it('Something else keeps the quick actions and swipes as they are', () => {
    const before = settings();
    answerAll(['tabs', 'other', 'three-column', 'dark', 'delay', 'on']);
    expect(settings()).toEqual(before);
    expect(screen.queryAllByTestId('quiz-change')).toHaveLength(0);
    expect(useSettingsStore.getState().tipsDone).toBe(true);
    fireEvent.click(screen.getByTestId('quiz-close'));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('the sample under the answers', () => {
  const preview = () => screen.getByTestId('quiz-preview');
  const shown = () => preview().dataset.value;
  const choice = (value) => document.querySelector(`[data-testid="quiz-choice"][data-value="${value}"]`);
  const goTo = (id) => { while (question() !== id) next(); };
  // Every answer's sample is drawn, one shown (the others hold the place): the shown one's window.
  const win = () => preview().querySelector('[data-testid="quiz-sample"][data-shown="true"] [data-testid="mini-workspace"]');

  it('every question has one, under its answers, showing the answer it has now', () => {
    const expected = { folders: 'tabs', from: 'other', reading: 'three-column', colors: 'dark', read: useSettingsStore.getState().markAsReadMode, notify: 'on' };
    for (const id of ['folders', 'from', 'reading', 'colors', 'read', 'notify']) {
      goTo(id);
      expect(preview().dataset.question, id).toBe(id);
      expect(shown(), id).toBe(expected[id]);
      const answers = document.querySelector('[data-testid="quiz-choice"]').parentElement;
      expect(answers.compareDocumentPosition(preview()) & Node.DOCUMENT_POSITION_FOLLOWING, id).toBeTruthy();
    }
  });

  it('draws the tips\' own samples over the person\'s own mail', () => {
    // Folders: tip 2's app window, its sidebar laid out as the answer.
    expect(win().querySelector('[data-testid="mini-sidebar"]').dataset.folders).toBe('tabs');
    expect(preview().textContent).toContain('Lunch with Joanna Kim');
    next();
    // Coming from: tip 6's playground for that app's buttons.
    expect(preview().querySelector('[data-testid="actions-playground"]')).not.toBeNull();
    next();
    expect(win().dataset.layout).toBe('beside');
    next();
    // Colours: tip 5's window in that theme.
    expect(win().dataset.theme).toBe('dark');
    next();
    expect(preview().querySelector('[data-testid="mark-read-sample"]')).not.toBeNull();
    next();
    expect(preview().querySelector('[data-testid="notification-banner"]')).not.toBeNull();
  });

  it('shows the answer the pointer is on, and the picked one again when it leaves', () => {
    fireEvent.mouseEnter(choice('tree'));
    expect(shown()).toBe('tree');
    expect(win().querySelector('[data-testid="mini-sidebar"]').dataset.folders).toBe('tree');
    fireEvent.mouseLeave(choice('tree'));
    expect(shown()).toBe('tabs');
    expect(win().querySelector('[data-testid="mini-sidebar"]').dataset.folders).toBe('tabs');
  });

  it('shows the answer keyboard focus is on, and the picked one again when focus leaves', () => {
    next(); next();
    fireEvent.focus(choice('two-column'));
    expect(shown()).toBe('two-column');
    expect(win().dataset.layout).toBe('below');
    fireEvent.blur(choice('two-column'));
    expect(shown()).toBe('three-column');
  });

  it('a click or tap picks the answer, and the sample stays on it', () => {
    fireEvent.mouseEnter(choice('shared'));
    fireEvent.click(choice('shared'));
    fireEvent.mouseLeave(choice('shared'));
    expect(shown()).toBe('shared');
    expect(choice('shared').getAttribute('aria-pressed')).toBe('true');
    // Each question has its own: the next starts on its own answer.
    next();
    expect(shown()).toBe('other');
    fireEvent.click(choice('gmail'));
    expect(shown()).toBe('gmail');
  });

  it('changes nothing in the app before Finish, however much is pointed at or picked', () => {
    vi.useFakeTimers();
    try {
      const before = settings();
      const root = { ...document.documentElement.dataset };
      for (const id of ['folders', 'from', 'reading', 'colors', 'read', 'notify']) {
        goTo(id);
        for (const el of document.querySelectorAll('[data-testid="quiz-choice"]:not(:disabled)')) {
          fireEvent.mouseEnter(el);
          fireEvent.focus(el);
          fireEvent.click(el);
          act(() => { vi.advanceTimersByTime(5000); });
          fireEvent.blur(el);
          fireEvent.mouseLeave(el);
        }
      }
      expect(settings()).toEqual(before);
      expect(useSettingsStore.getState().tipsDone).toBe(false);
      expect(document.documentElement.dataset.theme).toBe(root.theme);
      expect(useMailStore.getState().selectEmail).not.toHaveBeenCalled();
      expect(OWN[0].flags).toEqual(['\\Seen']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('draws Tree as it would look while the switcher is on, though it cannot be picked', () => {
    cleanup();
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'tabs' });
    render(<TipsQuiz onClose={onClose} />);
    fireEvent.mouseEnter(choice('tree'));
    expect(shown()).toBe('tree');
    expect(win().querySelector('[data-testid="mini-sidebar"]').dataset).toMatchObject({ folders: 'tree', accounts: 'list' });
  });

  it('is an email, not a dialog: no scroll region of its own, Back and Next under the sample', () => {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(screen.getByTestId('lifecycle-message').dataset.kind).toBe('quiz');
    expect(document.querySelector('[data-testid="quiz-body"]')).toBeNull();
    expect(preview().style.height).toBe('');
    const next = screen.getByTestId('quiz-next');
    expect(preview().compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('masks names and subjects in privacy mode, as the list does', () => {
    cleanup();
    const hydrated = vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true, peek: false, captureMask: false });
    setPrivacyDictionary(buildNameDictionary({ names: ['Joanna Kim', 'Ravi Mehta'] }), { ready: true });
    try {
      render(<TipsQuiz onClose={onClose} />);
      for (let i = 0; i < 6; i++) {
        expect(preview().textContent, question()).not.toMatch(/Joanna|Kim|Ravi|Mehta/);
        if (i < 5) next();
      }
    } finally {
      usePrivacyStore.setState({ enabled: false });
      setPrivacyDictionary(null, { ready: false });
      hydrated.mockRestore();
    }
  });
});
