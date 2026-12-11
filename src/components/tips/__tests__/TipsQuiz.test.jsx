// @vitest-environment jsdom
//
// "Set it all up now": six questions, one a screen, applied together at the
// end. The summary lists what changed with one Reset all, and finishing ends
// the tips.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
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

let onClose;
beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useThemeStore.setState({ theme: 'dark' });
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
