// @vitest-environment jsdom
//
// The delivered lessons read as ONE email thread from MailVault, "MailVault onboarding", in All
// inboxes and the topmost account's inbox only: a single row (the thread's subject, the lesson
// count, bold while any lesson is unread), opening it opens
// the oldest unread lesson (else the newest), its Delete removes the whole thread, and the reader
// steps through the delivered lessons with Previous / Next.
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

const api = await import('../../services/api');
const { useMailStore } = await import('../../stores/mailStore');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { useLifecycleStore, collapseTips } = await import('../../stores/lifecycleStore');
const { LifecycleListRow, useListTips } = await import('../LifecycleListRows');
const { LifecyclePinnedRows } = await import('../LifecyclePinnedRows');
const { LifecycleMessageView } = await import('../LifecycleMessageView');
const { formatDateTime } = await import('../../utils/dateFormat');
const { DEFAULT_QUICK_ACTIONS } = await import('../../utils/quickActions');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1, 9);
const tip = (n, seen) => ({ id: `tip:${n}`, kind: 'tip', atMs: T0 + n * DAY, seen, dismissed: false });
const NOTE = { id: 'free-nudge', kind: 'free-nudge', atMs: T0, seen: false, dismissed: false };
const L = () => useLifecycleStore.getState();

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  // A lesson with tabs asks once before it is left; asked already here, so Next simply moves on.
  useSettingsStore.getState().setLessonLeaveAsked(true);
  useMailStore.setState({ accounts: [{ id: 'a' }, { id: 'b' }], activeAccountId: 'a', activeMailbox: 'INBOX', unifiedFolder: null, mailboxScope: null, selectedEmailId: null });
  // As the daemon answers: newest first.
  useLifecycleStore.setState({ rows: [tip(3, false), tip(2, false), tip(1, true), NOTE], openId: null, peek: null, quizOpen: false });
  api.lifecycleDismiss.mockClear();
  api.lifecycleMarkSeen.mockClear();
});
afterEach(cleanup);

describe('the lessons as one thread', () => {
  it('collapses the delivered lessons into one row: the newest, its count, unread while any is', () => {
    const rows = collapseTips(L().rows);
    const tips = rows.filter((r) => r.kind === 'tip');
    expect(tips).toHaveLength(1);
    expect(tips[0]).toMatchObject({ id: 'tip:3', atMs: tip(3).atMs, seen: false, threadIds: ['tip:1', 'tip:2', 'tip:3'] });
    expect(rows.map((r) => r.id)).toContain('free-nudge');
    const read = collapseTips([tip(2, true), tip(1, true)]);
    expect(read[0].seen).toBe(true);
  });

  it('the inbox list gets one lesson row', () => {
    const { result } = renderHook(() => useListTips());
    expect(result.current.map((r) => r.id)).toEqual(['tip:3']);
  });

  it('shows only in All inboxes and the topmost account\'s inbox', () => {
    const shown = () => renderHook(() => useListTips()).result.current.map((r) => r.id);
    expect(shown()).toEqual(['tip:3']);
    useMailStore.setState({ activeAccountId: 'b' });
    expect(shown()).toEqual([]);
    useMailStore.setState({ activeMailbox: 'UNIFIED', unifiedFolder: 'INBOX' });
    expect(shown()).toEqual(['tip:3']);
    // Reordered: b is on top now; a hidden top account hands it to the next one.
    useMailStore.setState({ activeMailbox: 'INBOX', unifiedFolder: null });
    useSettingsStore.setState({ accountOrder: ['b', 'a'] });
    expect(shown()).toEqual(['tip:3']);
    useSettingsStore.setState({ hiddenAccounts: { b: true } });
    useMailStore.setState({ activeAccountId: 'a' });
    expect(shown()).toEqual(['tip:3']);
    // An account group's inbox shows it only when the group holds the top account (a).
    useSettingsStore.setState({ hiddenAccounts: {}, accountOrder: ['a', 'b'], accountGroups: { a: 'work', b: 'home' } });
    useMailStore.setState({ activeMailbox: 'UNIFIED', unifiedFolder: 'INBOX', unifiedGroup: 'work' });
    expect(shown()).toEqual(['tip:3']);
    useMailStore.setState({ unifiedGroup: 'home' });
    expect(shown()).toEqual([]);
    useMailStore.setState({ unifiedGroup: null });
    expect(shown()).toEqual(['tip:3']);
    useSettingsStore.setState({ accountGroups: {} });
    useMailStore.setState({ activeMailbox: 'INBOX', unifiedFolder: null, activeAccountId: 'a' });
    cleanup();
    useMailStore.setState({ activeAccountId: 'b' });
    render(<LifecyclePinnedRows tips />);
    expect(screen.queryAllByTestId('lifecycle-pinned-row')).toHaveLength(0);
  });

  it('the row reads "MailVault onboarding" with the count, and opens the oldest unread lesson', () => {
    const [head] = collapseTips(L().rows);
    render(<LifecycleListRow row={head} height={52} compact />);
    const row = screen.getByTestId('lifecycle-list-row');
    expect(t('tips.thread.subject')).toBe('MailVault onboarding');
    expect(row.textContent).toContain(t('tips.thread.subject'));
    expect(row.textContent).not.toContain(t('tips.t3.title'));
    expect(screen.getByTestId('lifecycle-thread-count').textContent).toBe('3');
    fireEvent.click(row);
    expect(L().openId).toBe('tip:2');
    expect(row.getAttribute('aria-current')).toBe('true');
  });

  // Beside the sender, where a conversation's count is: at the row's end the row actions cover it.
  it('counts the lessons right after the sender, in the list and pinned', () => {
    const [head] = collapseTips(L().rows);
    render(<LifecycleListRow row={head} height={52} compact />);
    const countFollowsSender = () => screen.getByTestId('lifecycle-thread-count').previousElementSibling?.textContent;
    expect(countFollowsSender()).toBe(t('lifecycle.from'));
    cleanup();
    render(<LifecyclePinnedRows tips />);
    expect(countFollowsSender()).toBe(t('lifecycle.from'));
  });

  it('with every lesson read, the row opens the newest', () => {
    useLifecycleStore.setState({ rows: [tip(2, true), tip(1, true)] });
    const [head] = collapseTips(L().rows);
    render(<LifecycleListRow row={head} height={52} compact />);
    fireEvent.click(screen.getByTestId('lifecycle-list-row'));
    expect(L().openId).toBe('tip:2');
  });

  it('its Delete removes every lesson of the thread, and nothing else', () => {
    const [head] = collapseTips(L().rows);
    useSettingsStore.setState({ quickActions: { ...DEFAULT_QUICK_ACTIONS, defaults: { ...DEFAULT_QUICK_ACTIONS.defaults,
      row: { ...DEFAULT_QUICK_ACTIONS.defaults.row, mode: 'inline', entries: [{ id: 'deleteServer', action: 'deleteServer' }] } } } });
    render(<LifecycleListRow row={head} height={52} compact />);
    fireEvent.click(screen.getByRole('button', { name: t('common.delete') }));
    expect(api.lifecycleDismiss.mock.calls.map((c) => c[0]).sort()).toEqual(['tip:1', 'tip:2', 'tip:3']);
    expect(L().rows.map((r) => r.id)).toEqual(['free-nudge']);
  });

  it('pinned, the lessons are one row too', () => {
    render(<LifecyclePinnedRows tips />);
    const rows = screen.getAllByTestId('lifecycle-pinned-row');
    expect(rows).toHaveLength(2);
    fireEvent.click(rows.find((r) => r.textContent.includes(t('tips.thread.subject'))));
    expect(L().openId).toBe('tip:2');
  });

  it('the reader steps through the delivered lessons with Previous and Next', () => {
    act(() => L().open('tip:2'));
    render(<LifecycleMessageView />);
    expect(screen.getByTestId('lesson-thread-position').textContent).toBe(t('tips.thread.position', { n: 2, total: 3 }));
    act(() => { fireEvent.click(screen.getByTestId('lesson-thread-next')); });
    expect(L().openId).toBe('tip:3');
    expect(screen.getByTestId('lesson-thread-next').disabled).toBe(true);
    act(() => { fireEvent.click(screen.getByTestId('lesson-thread-previous')); });
    act(() => { fireEvent.click(screen.getByTestId('lesson-thread-previous')); });
    expect(L().openId).toBe('tip:1');
    expect(screen.getByTestId('lesson-thread-previous').disabled).toBe(true);
  });

  it('the reader dates the open lesson', () => {
    act(() => L().open('tip:2'));
    render(<LifecycleMessageView />);
    expect(screen.getByTestId('lifecycle-message-date').textContent).toBe(formatDateTime(tip(2).atMs));
  });

  it('a delivered lesson is live: lesson 13\'s tabs switch and its options apply', () => {
    useSettingsStore.setState({ afterDeleteSelect: 'none' });
    useLifecycleStore.setState({ rows: [{ id: 'tip:13', kind: 'tip', atMs: T0, seen: false, dismissed: false, picked: true }] });
    act(() => L().open('tip:13'));
    const onOpenSettings = vi.fn();
    render(<LifecycleMessageView onOpenSettings={onOpenSettings} />);
    expect(screen.getByTestId('lifecycle-message').closest('[inert]')).toBeNull();
    act(() => { fireEvent.click(screen.getByRole('tab', { name: t('tips.t13.afterTab') })); });
    const next = screen.getAllByTestId('tip-option').find((b) => b.dataset.value === 'next');
    act(() => { fireEvent.click(next); });
    expect(useSettingsStore.getState().afterDeleteSelect).toBe('next');
    act(() => { fireEvent.click(screen.getByTestId('tip-more-settings')); });
    expect(onOpenSettings).toHaveBeenCalledWith(expect.objectContaining({ tab: 'mail-preferences' }));
  });
});
