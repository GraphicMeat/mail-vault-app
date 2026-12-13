// @vitest-environment jsdom
//
// Settings > Help lists the lessons (the daily tips): any of them opens in the
// reader as a read-only preview, and "Start the lessons again" restarts their
// daily delivery after a short inline confirmation. The settings the lessons
// changed stay as they are. Search finds the card by "lessons"; the phone has
// no lessons.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ ok: true }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ ok: true }),
  lifecycleResetTips: vi.fn().mockResolvedValue({ ok: true, removed: 2 }),
}));
vi.mock('../../../services/billingApi', () => ({ openInBrowser: vi.fn(() => Promise.resolve(true)) }));

const api = await import('../../../services/api');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useLifecycleStore, runLessonAction } = await import('../../../stores/lifecycleStore');
const { TIPS } = await import('../../../data/tips.js');
const { HelpSettings } = await import('../HelpSettings');
const { settingSearchGroups, MOBILE_SETTINGS, onPhone } = await import('../settingsManifest');

const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const S = () => useSettingsStore.getState();
const card = () => present(screen.queryByTestId('settings-lessons'), 'lessons card');

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [{ id: 'tip:1', kind: 'tip', atMs: 1, seen: true, dismissed: false }], openId: null, peek: null });
  api.lifecycleResetTips.mockClear();
  api.lifecycleSync.mockClear();
});
afterEach(() => cleanup());

describe('Help: the lessons', () => {
  it('lists every lesson with its still, its number and its title', () => {
    render(<HelpSettings onClose={vi.fn()} onReportBug={vi.fn()} />);
    const rows = within(card()).getAllByTestId('lesson-row');
    expect(rows).toHaveLength(TIPS.length);
    expect(rows).toHaveLength(25);
    rows.forEach((row, i) => {
      expect(row.tagName).toBe('BUTTON');
      expect(row.querySelector('img').getAttribute('src')).toBe(TIPS[i].still);
      expect(row.textContent).toContain(String(i + 1));
      expect(row.textContent).toContain(t(TIPS[i].titleKey));
    });
    expect(card().textContent).toContain(t('settings.lessons.title'));
  });

  it('a lesson opens in the reader as a preview, delivered or not, and Settings closes', () => {
    const onClose = vi.fn();
    render(<HelpSettings onClose={onClose} onReportBug={vi.fn()} />);
    fireEvent.click(within(card()).getAllByTestId('lesson-row')[8]);
    expect(useLifecycleStore.getState().peek).toBe(9);
    expect(onClose).toHaveBeenCalled();
    expect(useLifecycleStore.getState().rows.map((r) => r.id)).toEqual(['tip:1']);
  });

  it('in the Settings window, a lesson and the quiz are handed to the main window, not opened here', () => {
    const onLessonAction = vi.fn();
    const onClose = vi.fn();
    render(<HelpSettings onClose={onClose} onReportBug={vi.fn()} onLessonAction={onLessonAction} />);
    fireEvent.click(within(card()).getAllByTestId('lesson-row')[8]);
    expect(onLessonAction).toHaveBeenLastCalledWith('lesson:9');
    fireEvent.click(within(card()).getByTestId('lessons-quiz'));
    expect(onLessonAction).toHaveBeenLastCalledWith('quiz');
    expect(useLifecycleStore.getState()).toMatchObject({ peek: null, quizOpen: false });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('the main window runs a handed-over lesson or quiz', () => {
    expect(runLessonAction('lesson:9')).toBe(true);
    expect(useLifecycleStore.getState().peek).toBe(9);
    expect(runLessonAction('quiz')).toBe(true);
    expect(useLifecycleStore.getState().quizOpen).toBe(true);
    expect(runLessonAction('report-bug')).toBe(false);
  });

  it('holds Replay the tour and Start the lessons again under the list', () => {
    render(<HelpSettings onClose={vi.fn()} onReportBug={vi.fn()} />);
    const list = within(card()).getAllByTestId('lesson-row').at(-1);
    for (const id of ['settings-reset-onboarding', 'lessons-restart']) {
      const el = present(within(card()).queryByTestId(id), id);
      expect(list.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING, id).toBeTruthy();
    }
  });

  it('Start the lessons again asks inline first; Cancel changes nothing', () => {
    render(<HelpSettings onClose={vi.fn()} onReportBug={vi.fn()} />);
    const before = { ...S() };
    fireEvent.click(screen.getByTestId('lessons-restart'));
    const ask = present(screen.queryByTestId('lessons-restart-confirm'), 'inline confirm');
    expect(ask.closest('[role="dialog"]')).toBeNull();
    expect(ask.textContent).toContain(t('settings.lessons.restartConfirm'));
    fireEvent.click(within(ask).getByRole('button', { name: t('common.cancel') }));
    expect(screen.queryByTestId('lessons-restart-confirm')).toBeNull();
    expect(api.lifecycleResetTips).not.toHaveBeenCalled();
    expect(S().tipsStartedAt).toBe(before.tipsStartedAt);
  });

  it('restarts delivery with lesson 1 now, and leaves the settings the lessons changed alone', async () => {
    useSettingsStore.setState({ tipMessages: false, tipsDone: true, tipsStartedAt: 5, sidebarFolders: 'tree', threadMode: 'flat' });
    render(<HelpSettings onClose={vi.fn()} onReportBug={vi.fn()} />);
    fireEvent.click(screen.getByTestId('lessons-restart'));
    const now = Date.now();
    // The daemon forgets the tips before the new start is relayed: the main window resyncs on it
    // and must find lesson 1, not the tips from before.
    let startAtReset;
    api.lifecycleResetTips.mockImplementationOnce(async () => { startAtReset = S().tipsStartedAt; return { ok: true, removed: 2 }; });
    await act(async () => { fireEvent.click(screen.getByTestId('lessons-restart-yes')); });
    expect(api.lifecycleResetTips).toHaveBeenCalledTimes(1);
    expect(startAtReset).toBe(5);
    expect(S()).toMatchObject({ tipMessages: true, tipsDone: false, sidebarFolders: 'tree', threadMode: 'flat' });
    // Backdated a day: lesson 1 is due on the sync that follows, lesson 2 tomorrow.
    expect(S().tipsStartedAt).toBeGreaterThanOrEqual(now - 24 * 60 * 60 * 1000);
    expect(S().tipsStartedAt).toBeLessThanOrEqual(Date.now() - 24 * 60 * 60 * 1000);
    expect(useLifecycleStore.getState().rows.filter((r) => r.kind === 'tip')).toEqual([]);
    expect(present(screen.queryByTestId('lessons-restart-done'), 'done line').textContent).toBe(t('settings.lessons.restarted'));
  });
});

describe('the lessons in search', () => {
  it('Help\'s lessons card is found by "lessons", and is not on the phone', () => {
    const entry = settingSearchGroups.filter((g) => g.id === 'help').flatMap((g) => g.settings)
      .find(([key]) => key === 'settings.lessons.title');
    expect(present(entry, 'search entry')[1]).toMatch(/\blessons\b/);
    expect(typeof MOBILE_SETTINGS['settings.lessons.title']).toBe('string');
    expect(onPhone(MOBILE_SETTINGS['settings.lessons.title'])).toBe(false);
  });
});

describe('the lifecycle store', () => {
  it('peeks a lesson without delivering it, and close ends the peek', () => {
    useLifecycleStore.getState().peekTip(4);
    expect(useLifecycleStore.getState()).toMatchObject({ peek: 4, openId: null });
    useLifecycleStore.getState().close();
    expect(useLifecycleStore.getState().peek).toBeNull();
  });
});
