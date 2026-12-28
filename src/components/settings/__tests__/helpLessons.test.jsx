// @vitest-environment jsdom
//
// Settings > Help lists the lessons (the daily tips): a picked one arrives now in the lessons'
// thread ("MailVault onboarding") and opens in the reader, its options live, and "Start the lessons again" restarts their
// daily delivery after a short inline confirmation. The settings the lessons
// changed stay as they are. Search finds the card by "lessons"; mobile has its own interactive lessons.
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
  lifecycleDeliverTip: vi.fn(),
}));
vi.mock('../../../services/billingApi', () => ({ openInBrowser: vi.fn(() => Promise.resolve(true)) }));

const api = await import('../../../services/api');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useLifecycleStore, runLessonAction } = await import('../../../stores/lifecycleStore');
const { TIPS } = await import('../../../data/tips.js');
const { HelpSettings } = await import('../HelpSettings');
const { settingSearchGroups, MOBILE_SETTINGS, onPhone } = await import('../settingsManifest');

const TIP1 = { id: 'tip:1', kind: 'tip', atMs: 1, seen: true, dismissed: false };
const picked = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.now(), seen: false, dismissed: false, picked: true });
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0)); });
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const S = () => useSettingsStore.getState();
const card = () => present(screen.queryByTestId('settings-lessons'), 'lessons card');

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [TIP1], openId: null, peek: null, quizOpen: false });
  api.lifecycleResetTips.mockClear();
  api.lifecycleDeliverTip.mockReset();
  api.lifecycleDeliverTip.mockImplementation(async (n) => ({ id: `tip:${n}`, rows: [picked(n), TIP1] }));
  api.lifecycleSync.mockReset();
  api.lifecycleSync.mockResolvedValue({ rows: [] });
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

  it('a lesson arrives now in the lessons\' thread and opens in the reader, live, and Settings closes', async () => {
    const onClose = vi.fn();
    useMailStore.setState({ selectedEmailId: 'e1', selectedEmail: { id: 'e1' } });
    render(<HelpSettings onClose={onClose} onReportBug={vi.fn()} />);
    fireEvent.click(within(card()).getAllByTestId('lesson-row')[8]);
    await settle();
    expect(api.lifecycleDeliverTip).toHaveBeenCalledWith(9, expect.objectContaining({ tipsReady: expect.any(Number) }));
    expect(useLifecycleStore.getState()).toMatchObject({ openId: 'tip:9', peek: null });
    expect(useLifecycleStore.getState().rows.map((r) => r.id)).toEqual(['tip:9', 'tip:1']);
    expect(useMailStore.getState().selectedEmailId).toBeNull();
    expect(onClose).toHaveBeenCalled();
  });

  it('a lesson picked with the lessons stopped still arrives and opens', async () => {
    useSettingsStore.setState({ tipMessages: false, tipsDone: true });
    expect(runLessonAction('lesson:13')).toBe(true);
    await settle();
    expect(useLifecycleStore.getState()).toMatchObject({ openId: 'tip:13', peek: null });
    // A sync while they are stopped keeps the picked lesson, as the daemon lists it.
    api.lifecycleSync.mockResolvedValue({ rows: [picked(13)] });
    await act(async () => { await useLifecycleStore.getState().sync(); });
    expect(useLifecycleStore.getState().rows.map((r) => r.id)).toEqual(['tip:13']);
    // The notes about Premium off too: still asked, still listed.
    useSettingsStore.setState({ lifecycleMessages: false });
    await act(async () => { await useLifecycleStore.getState().sync(); });
    expect(useLifecycleStore.getState().rows.map((r) => r.id)).toEqual(['tip:13']);
    expect(useLifecycleStore.getState().openId).toBe('tip:13');
  });

  it('with no daemon, a picked lesson shows as its preview', async () => {
    api.lifecycleDeliverTip.mockRejectedValueOnce(new Error('daemon.unavailable'));
    runLessonAction('lesson:9');
    await settle();
    expect(useLifecycleStore.getState()).toMatchObject({ peek: 9, openId: null });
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

  it('the main window runs a handed-over lesson or quiz', async () => {
    expect(runLessonAction('lesson:9')).toBe(true);
    await settle();
    expect(useLifecycleStore.getState().openId).toBe('tip:9');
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
    // In the row's place, not under it: there it was out of sight at the end of the page.
    expect(screen.queryByTestId('lessons-restart')).toBeNull();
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
  it('Help\'s lessons card is found by "lessons", on both desktop and mobile', () => {
    const entry = settingSearchGroups.filter((g) => g.id === 'help').flatMap((g) => g.settings)
      .find(([key]) => key === 'settings.lessons.title');
    expect(present(entry, 'search entry')[1]).toMatch(/\blessons\b/);
    expect(onPhone(MOBILE_SETTINGS['settings.lessons.title'])).toBe(true);
    expect(onPhone(MOBILE_SETTINGS['settings.lessons.restart'])).toBe(true);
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
