// @vitest-environment jsdom
//
// "MailVault onboarding" unfolds in the inbox list as a mail thread does: a chevron on its row, its
// lessons drawn under it as rows of their own (oldest first, indented), each opening its lesson.
// The reader shows the open lesson alone, no list of lessons over it.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { setLocale, t } from '../../i18n/index.js';

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ ok: true }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ ok: true }),
}));

const { useMailStore } = await import('../../stores/mailStore');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { useLifecycleStore, collapseTips } = await import('../../stores/lifecycleStore');
const { LifecycleListRow, useListTipBands } = await import('../LifecycleListRows');
const { LifecyclePinnedRows } = await import('../LifecyclePinnedRows');
const { LifecycleMessageView } = await import('../LifecycleMessageView');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1, 9);
const tip = (n, seen) => ({ id: `tip:${n}`, kind: 'tip', atMs: T0 + n * DAY, seen, dismissed: false });
const L = () => useLifecycleStore.getState();
const items = () => screen.queryAllByTestId('lesson-thread-item');

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.getState().setLessonLeaveAsked(true);
  useMailStore.setState({ accounts: [{ id: 'a' }], activeAccountId: 'a', activeMailbox: 'INBOX', unifiedFolder: null, mailboxScope: null, selectedEmailId: null });
  useLifecycleStore.setState({ rows: [tip(3, false), tip(2, false), tip(1, true)], openId: null, peek: null, quizOpen: false, tipsUnfolded: false });
});
afterEach(cleanup);

describe('the lessons\' thread unfolds in the list', () => {
  it('a chevron unfolds the lessons under the thread row, oldest first, and folds them again', () => {
    const [head] = collapseTips(L().rows);
    render(<LifecycleListRow row={head} height={52} compact threadSlot />);
    expect(items()).toHaveLength(0);
    const chevron = screen.queryAllByTestId('thread-expand');
    expect(chevron).toHaveLength(1);
    expect(chevron[0].getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(chevron[0]);
    expect(L().openId).toBeNull();
    expect(screen.getByTestId('thread-expand').getAttribute('aria-expanded')).toBe('true');
    const rows = items();
    expect(rows).toHaveLength(3);
    [1, 2, 3].forEach((n, i) => expect(rows[i].textContent).toContain(t(`tips.t${n}.title`)));
    expect(rows[0].dataset.unread).toBe('false');
    expect(rows[1].dataset.unread).toBe('true');
    fireEvent.click(screen.getByTestId('thread-expand'));
    expect(items()).toHaveLength(0);
  });

  it('a lesson row opens its lesson and is the one marked open', () => {
    useLifecycleStore.setState({ tipsUnfolded: true });
    const [head] = collapseTips(L().rows);
    render(<LifecycleListRow row={head} height={52} compact threadSlot />);
    expect(items()).toHaveLength(3);
    act(() => { fireEvent.click(items()[2]); });
    expect(L().openId).toBe('tip:3');
    expect(items()[2].getAttribute('aria-current')).toBe('true');
    expect(items()[0].getAttribute('aria-current')).toBeNull();
    // The marked row spans the list as a mail does; only its text steps in, border or not.
    expect(items()[2].className).toContain('border-l-2');
    expect(items()[2].className).toContain('pl-[38px]');
    expect(items()[0].className).toContain('pl-10');
    for (const row of items()) expect(row.className).not.toMatch(/\bml-/);
  });

  it('opening the thread unfolds it at its oldest unread lesson', () => {
    const [head] = collapseTips(L().rows);
    render(<LifecycleListRow row={head} height={52} compact threadSlot />);
    act(() => { fireEvent.click(screen.getAllByTestId('lifecycle-list-row')[0]); });
    expect(L().openId).toBe('tip:2');
    expect(items()).toHaveLength(3);
    expect(items()[1].getAttribute('aria-current')).toBe('true');
  });

  it('a lone lesson has no chevron', () => {
    useLifecycleStore.setState({ rows: [tip(1, false)] });
    const [head] = collapseTips(L().rows);
    render(<LifecycleListRow row={head} height={52} compact threadSlot />);
    expect(screen.queryAllByTestId('thread-expand')).toHaveLength(0);
  });

  it('the unfolded lessons take their rows\' height in the list', () => {
    // One mail row, older than every lesson: the thread is drawn in its slot.
    const props = { threadedDisplay: [{ type: 'email', email: { date: new Date(T0).toISOString() } }], rowCount: 1, unreadOnly: false,
      isExplorer: false, emailListGrouping: 'date', activeViewId: null, searchActive: false, showSkeleton: false, loading: false,
      viewLoading: false, hasMoreEmails: false, monthHeaders: new Map(), monthHeaderHeight: 0, rowHeight: 50, isCompact: true,
      listDensity: 'comfortable', threadMode: 'expandable' };
    const { result, rerender } = renderHook(() => useListTipBands(props));
    expect(result.current.tipBandPx(0)).toBe(50);
    act(() => useLifecycleStore.setState({ tipsUnfolded: true }));
    rerender();
    expect(result.current.tipBandPx(0)).toBe(200);
  });

  it('waits for its place in All Inboxes while an account has not been checked once', () => {
    const newer = [{ type: 'email', email: { uid: 1, date: new Date(T0 + 90 * DAY).toISOString() } }];
    const bands = () => renderHook(() => useListTipBands({ threadedDisplay: newer, rowCount: 1, unreadOnly: false, isExplorer: false,
      emailListGrouping: 'chronological', activeViewId: null, searchActive: false, showSkeleton: false, loading: false, viewLoading: false,
      hasMoreEmails: false, monthHeaders: new Map(), monthHeaderHeight: 30, rowHeight: 52, isCompact: true, listDensity: 'default', threadMode: 'expandable' }));
    useMailStore.setState({ activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedFolder: 'INBOX', loadingProgress: null, firstCheckPending: true });
    expect(bands().result.current.tipPlacement.tail).toHaveLength(0);
    act(() => { useMailStore.setState({ firstCheckPending: false }); });
    expect(bands().result.current.tipPlacement.tail).toHaveLength(1);
  });

  it('pinned, the thread unfolds too', () => {
    render(<LifecyclePinnedRows tips />);
    expect(items()).toHaveLength(0);
    const chevron = screen.queryAllByTestId('thread-expand');
    expect(chevron).toHaveLength(1);
    fireEvent.click(chevron[0]);
    expect(items()).toHaveLength(3);
    act(() => { fireEvent.click(items()[0]); });
    expect(L().openId).toBe('tip:1');
  });

  it('the reader shows the open lesson alone, no list of the lessons over it', () => {
    act(() => L().open('tip:2'));
    render(<LifecycleMessageView />);
    expect(screen.queryByTestId('lesson-thread-list')).toBeNull();
    expect(screen.getByRole('heading', { name: t('tips.t2.title') })).toBeTruthy();
  });
});
