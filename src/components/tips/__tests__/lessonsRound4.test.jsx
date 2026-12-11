// @vitest-environment jsdom
//
// The owner's fourth round on the lessons: the capsule tab bar is the app's one tab element,
// centred, on every strip of tabs; a lesson with tabs invites a person to try them and, the one
// time they leave it without having switched tab, asks whether they are sure and points at the
// tab bar; the quiz is an email in the reader, not a dialog.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { setLocale, t } from '../../../i18n/index.js';
import { listSourceFiles } from '../../../../scripts/lib/sourceFiles.mjs';
import { readStyleSheet } from '../../../styles/__tests__/readStyleSheet.js';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
  previewNotificationSound: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../services/billingApi', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchPricing: vi.fn().mockRejectedValue(new Error('offline')),
}));
// Every lesson as if approved: lessons 5, 6 and 11 (the ones with tabs) wait for the owner's review,
// and the reader shows a delivered lesson only once it is (`tipForRow`, TIPS_READY).
vi.mock('../../../data/tips.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, tipForRow: (row) => (row?.kind === 'tip' ? real.TIPS[Number(String(row.id).slice('tip:'.length)) - 1] ?? null : null) };
});
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { LifecycleMessageView } = await import('../../LifecycleMessageView');
const { openLifecycleRow } = await import('../../LifecycleListRows');
const { LessonsCard } = await import('../../settings/LessonsCard');
const { SettingsTabs } = await import('../../ui/SettingsTabs');

const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: true, dismissed: false });
const mail = (uid, extra = {}) => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@example.com>`,
  subject: `Subject ${uid}`, from: { name: `Sender ${uid}`, address: `s${uid}@example.com` },
  date: new Date(Date.UTC(2026, 11, 1, 20 - uid)).toISOString(), flags: ['\\Seen'],
  isArchived: false, source: 'server', ...extra,
});
const OWN = [mail(1, { snippet: 'See you at noon' }), mail(2), mail(3)];
const MAILBOXES = [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' }, { path: 'Clients', name: 'Clients' }];

const life = () => useLifecycleStore.getState();
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const byTestId = (id) => document.querySelector(`[data-testid="${id}"]`);
const leaveDialog = () => screen.queryByRole('dialog', { name: t('tips.leave.title') });
const before = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/** The reader with lesson `n` open (and its row delivered), as the app draws it. */
function openLesson(n, extraRows = []) {
  useLifecycleStore.setState({ rows: [tipRow(n), ...extraRows], openId: `tip:${n}`, peek: null, quizOpen: false });
  return render(<LifecycleMessageView onOpenBilling={vi.fn()} onOpenSettings={vi.fn()} />);
}

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null, quizOpen: false });
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: OWN, emails: OWN, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: MAILBOXES, selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(() => { cleanup(); });

// ── 1: one tab bar, everywhere ──────────────────────────────────────────────────────────────────

describe('1: the capsule tab bar is the app\'s tab element', () => {
  it('SettingsTabs draws the capsule bar by default, the open tab a raised pill', () => {
    render(<SettingsTabs tabs={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]} value="a" onChange={vi.fn()} label="x"><p>x</p></SettingsTabs>);
    const list = screen.getByRole('tablist');
    expect(list.classList.contains('tab-bar'), list.className).toBe(true);
    expect(list.dataset.variant).toBeUndefined();
    for (const tab of within(list).getAllByRole('tab')) expect(tab.classList.contains('tab-bar-tab'), tab.className).toBe(true);
  });

  it('sits centred in its container, and a bar wider than it scrolls from its first tab', () => {
    const css = readStyleSheet('src/styles/index.css');
    const start = css.search(/(^|\n)\.tab-bar\s*\{/);
    expect(start, '.tab-bar rule in index.css').toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf('}', start));
    expect(rule).toMatch(/margin-inline:\s*auto/);
    expect(rule).toMatch(/max-width:\s*100%/);
    expect(rule).toMatch(/overflow-x:\s*auto/);
    // Centring the scroller's own content would cut off the first tabs of a bar that overflows.
    expect(rule).not.toMatch(/justify-content:\s*center/);
  });

  it('no strip of tabs in the app is drawn by hand: every one is the tab bar', () => {
    const files = listSourceFiles(['src'], ['.js', '.jsx'], { exclude: ['__tests__', '.test.'] });
    // A JSX attribute or a props object, not a selector that finds one (`[role="tablist"]`).
    const drawn = files.filter((file) => /(?<![[\w])role=["']tablist["']|role:\s*["']tablist["']/.test(readFileSync(file, 'utf8')));
    expect(drawn).toEqual(['src/components/ui/SettingsTabs.jsx']);
  });

  it('the bar on its own keeps a strip\'s ids, test ids, panel and keys', async () => {
    const { TabBar } = await import('../../ui/SettingsTabs');
    expect(typeof TabBar).toBe('function');
    const onChange = vi.fn();
    const tabs = ['map', 'timeline'].map((id) => ({ id, label: id, tabId: `x-tab-${id}`, panelId: `x-panel-${id}`, testId: `x-tab-${id}` }));
    render(<TabBar tabs={tabs} value="map" onChange={onChange} label="Views" />);
    const list = screen.getByRole('tablist', { name: 'Views' });
    const [map, timeline] = within(list).getAllByRole('tab');
    expect(map.id).toBe('x-tab-map');
    expect(map.dataset.testid).toBe('x-tab-map');
    expect(map.getAttribute('aria-controls')).toBe('x-panel-map');
    expect(map.tabIndex).toBe(0);
    expect(timeline.tabIndex).toBe(-1);
    fireEvent.keyDown(map, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('timeline');
    fireEvent.click(timeline);
    expect(onChange).toHaveBeenLastCalledWith('timeline');
  });

  it('a lesson\'s tabs are the same bar', () => {
    openLesson(11);
    const list = screen.getByRole('tablist');
    expect(list.classList.contains('tab-bar')).toBe(true);
    expect(list.dataset.variant).toBeUndefined();
  });
});

// ── 2: try the tabs, and the one question before leaving ────────────────────────────────────────

describe('2: a lesson with tabs asks once before it is left untried', () => {
  const close = () => fireEvent.click(screen.getByTestId('lifecycle-message-close'));
  const tabs = () => screen.getAllByRole('tab');

  it('invites them to try each tab, in a line above the tab bar', () => {
    openLesson(11);
    const invite = present(byTestId('tip-tabs-try'), 'the line that invites them to try the tabs');
    expect(invite.textContent).toBe(t('tips.tryTabs'));
    expect(before(invite, screen.getByRole('tablist'))).toBe(true);
    cleanup();
    openLesson(2);
    expect(byTestId('tip-tabs-try')).toBeNull();
  });

  it('closing it untried asks once, keeps it open and calls out the tab bar', () => {
    openLesson(11);
    close();
    expect(leaveDialog(), 'the leave question').toBeTruthy();
    expect(leaveDialog().textContent).toContain(t('tips.leave.body'));
    expect(life().openId).toBe('tip:11');
    expect(useSettingsStore.getState().lessonLeaveAsked).toBe(true);
    expect(screen.getByRole('tablist').dataset.highlight).toBe('true');
    fireEvent.click(screen.getByTestId('lesson-leave-stay'));
    expect(leaveDialog()).toBeNull();
    expect(life().openId).toBe('tip:11');
    expect(screen.getByRole('tablist').dataset.highlight).toBe('true');
    // Asked once: the next way out just goes.
    close();
    expect(leaveDialog()).toBeNull();
    expect(life().openId).toBeNull();
  });

  it('Leave goes where they were going', () => {
    openLesson(11);
    close();
    fireEvent.click(screen.getByTestId('lesson-leave-go'));
    expect(life().openId).toBeNull();
  });

  it('opening another lesson row asks the same way, and Leave opens it', () => {
    openLesson(11, [tipRow(2)]);
    act(() => openLifecycleRow(tipRow(2)));
    expect(leaveDialog(), 'the leave question').toBeTruthy();
    expect(life().openId).toBe('tip:11');
    fireEvent.click(screen.getByTestId('lesson-leave-go'));
    expect(life().openId).toBe('tip:2');
  });

  it('the quiz link in its footer asks the same way', () => {
    openLesson(11);
    fireEvent.click(screen.getByTestId('tip-quiz'));
    expect(leaveDialog(), 'the leave question').toBeTruthy();
    expect(life().quizOpen).toBe(false);
  });

  it('never asks once a tab was switched in it', () => {
    openLesson(11);
    fireEvent.click(tabs()[1]);
    close();
    expect(leaveDialog()).toBeNull();
    expect(life().openId).toBeNull();
    expect(useSettingsStore.getState().lessonLeaveAsked).toBe(false);
  });

  it('never asks a second time, in any lesson', () => {
    useSettingsStore.setState({ lessonLeaveAsked: true });
    openLesson(5);
    close();
    expect(leaveDialog()).toBeNull();
    expect(life().openId).toBeNull();
  });

  it('never asks for a lesson without tabs, nor for a preview', () => {
    openLesson(2);
    close();
    expect(leaveDialog()).toBeNull();
    expect(life().openId).toBeNull();
    cleanup();
    openLesson(2);
    act(() => life().peekTip(11));
    close();
    expect(leaveDialog()).toBeNull();
    expect(life().peek).toBeNull();
  });

  it('the called-out tab bar rings: a pulse, and a still ring under reduced motion', () => {
    const css = readStyleSheet('src/styles/index.css');
    expect(css).toMatch(/\.tab-bar\[data-highlight="true"\]\s*\{[^}]*box-shadow/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{[^@]*\.tab-bar\[data-highlight="true"\]\s*\{[^}]*animation/);
  });
});

// ── 4: the quiz is an email ─────────────────────────────────────────────────────────────────────

describe('4: the quiz opens as an email in the reader', () => {
  const next = () => fireEvent.click(screen.getByTestId('quiz-next'));
  const reader = () => screen.getByTestId('lifecycle-message');

  it('the footer\'s link opens it in the reader, in a note\'s frame, not a dialog', () => {
    openLesson(2);
    fireEvent.click(screen.getByTestId('tip-quiz'));
    expect(life().quizOpen).toBe(true);
    expect(reader().dataset.kind).toBe('quiz');
    expect(reader().querySelector('h2').textContent).toBe(t('tips.quiz.title'));
    expect(reader().contains(present(byTestId('tips-quiz'), 'the quiz'))).toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('a question: progress at the top, its answers as cards, its sample full size under them, Back and Next at the bottom', () => {
    act(() => life().openQuiz());
    render(<LifecycleMessageView onOpenBilling={vi.fn()} onOpenSettings={vi.fn()} />);
    const progress = present(byTestId('quiz-progress'), 'progress');
    const question = screen.getByTestId('quiz-question');
    const preview = screen.getByTestId('quiz-preview');
    expect(present(byTestId('quiz-art'), 'the quiz art')).toBeTruthy();
    expect(before(progress, question)).toBe(true);
    expect(before(screen.getAllByTestId('quiz-choice').at(-1), preview)).toBe(true);
    expect(before(preview, screen.getByTestId('quiz-next'))).toBe(true);
    // The reader scrolls, as for any email: no scroll region of its own, no fixed height, no scaling.
    expect(byTestId('quiz-body')).toBeNull();
    expect(preview.style.height).toBe('');
    expect(preview.style.overflow).toBe('');
    expect(byTestId('quiz-fit')).toBeNull();
  });

  it('the summary stays in the reader after Finish takes the lesson rows away', () => {
    useLifecycleStore.setState({ rows: [tipRow(2)], openId: 'tip:2', peek: null, quizOpen: false });
    act(() => life().openQuiz());
    render(<LifecycleMessageView onOpenBilling={vi.fn()} onOpenSettings={vi.fn()} />);
    for (let i = 0; i < 6; i++) next();
    // Finish ends the tips: the next sync drops every lesson row and the open one with it.
    act(() => useLifecycleStore.setState({ rows: [], openId: null }));
    expect(useSettingsStore.getState().tipsDone).toBe(true);
    expect(present(byTestId('quiz-summary'), 'the summary')).toBeTruthy();
    expect(present(byTestId('quiz-done-art'), 'the done art')).toBeTruthy();
    expect(reader().dataset.kind).toBe('quiz');
    fireEvent.click(screen.getByTestId('quiz-close'));
    expect(life().quizOpen).toBe(false);
  });

  it('opening a lesson, closing the reader or a preview puts the quiz away', () => {
    useLifecycleStore.setState({ rows: [tipRow(2)] });
    act(() => life().openQuiz());
    act(() => life().open('tip:2'));
    expect(life().quizOpen).toBe(false);
    act(() => life().openQuiz());
    act(() => life().close());
    expect(life().quizOpen).toBe(false);
    act(() => life().openQuiz());
    act(() => life().peekTip(3));
    expect(life().quizOpen).toBe(false);
    act(() => life().openQuiz());
    expect(life().peek).toBeNull();
  });

  it('Help > Lessons offers it too, and opens it in the reader', () => {
    const onClose = vi.fn();
    render(<LessonsCard onClose={onClose} />);
    fireEvent.click(present(byTestId('lessons-quiz'), 'the quiz in Help > Lessons'));
    expect(life().quizOpen).toBe(true);
    expect(onClose).toHaveBeenCalled();
  });
});

// Every new line is in every language the app ships.
describe('copy', () => {
  it('has the new lines in all 9 locales, without em dashes', async () => {
    for (const locale of ['en', 'de', 'es', 'fr', 'it', 'ja', 'ko', 'pt-BR', 'zh-Hans']) {
      const catalog = JSON.parse(readFileSync(`src/i18n/locales/${locale}.json`, 'utf8'));
      for (const key of ['tips.tryTabs', 'tips.leave.title', 'tips.leave.body', 'tips.leave.stay', 'tips.leave.go']) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(catalog[key]).not.toMatch(/\u2014/);
      }
    }
  });
});
