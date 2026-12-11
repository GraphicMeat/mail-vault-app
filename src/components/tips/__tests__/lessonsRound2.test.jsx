// @vitest-environment jsdom
//
// The owner's second round on the daily tips: the footer names tomorrow's tip
// on every tip and opens a read-only preview of it; the sample window outlines
// the part an option changes; tip 5 offers your own colours; tip 6 a big
// playground, a "try it" card and the button colours; tip 7 a real swipe; tip 9
// an Undo and a Reset sample; tip 11 the same wordy messages in every tab;
// tip 12 what a backup is, a reminder of tip 1 and a gentle Premium line; the
// quiz keeps one size while the pointer moves.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';
import en from '../../../i18n/locales/en.json';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
  previewNotificationSound: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const api = await import('../../../services/api');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { normalizeQuickActions } = await import('../../../utils/quickActions');
const { customTokens } = await import('../../../utils/customPalette');
const { SWIPE_RELEASE_MS } = await import('../../../utils/swipeGesture');
const { TIPS } = await import('../../../data/tips.js');
const { TipMessageView } = await import('../TipMessageView');
const { LifecycleMessageView } = await import('../../LifecycleMessageView');
const { TipsQuiz } = await import('../TipsQuiz');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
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

const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const option = (setting, value) => document.querySelector(`[data-testid="tip-option"][data-setting="${setting}"][data-value="${value}"]`);
const cardOf = (setting, value) => present(option(setting, value), `${setting}=${value}`).closest('[data-testid="tip-card"]');
const previewOf = (setting, value) => present(cardOf(setting, value).querySelector('[data-testid="tip-preview"]'), `${setting}=${value} preview`);
const mini = (setting, value) => present(previewOf(setting, value).querySelector('[data-testid="mini-workspace"]'), `${setting}=${value} window`);
const focusOf = (win) => [...win.querySelectorAll('[data-testid="mini-focus"]')];
const tab = (name) => present(screen.queryByRole('tab', { name }), name);
// Tips 5 and 6 show one group a tab (round 3): open the tab that holds a setting.
const TAB_OF = { theme: 'tips.t5.themeIntro', palette: 'tips.t5.paletteIntro', appIcon: 'settings.icons.title',
  quickActionPreset: 'tips.t6.buttonsTab', quickActionPalette: 'tips.t6.coloursIntro' };
const toTab = (setting) => fireEvent.click(tab(t(TAB_OF[setting])));

function openTip(n, props = {}) {
  return render(<TipMessageView row={tipRow(n)} tip={TIPS[n - 1]} onOpenSettings={props.onOpenSettings || vi.fn()} />);
}

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null });
  api.lifecycleSync.mockClear();
  api.lifecycleMarkSeen.mockClear();
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: OWN, emails: OWN, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
      { path: 'Archive', name: 'Archive', specialUse: '\\Archive' }, { path: 'Clients', name: 'Clients' }],
    selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

// ── A: tomorrow on every tip, as a link to a read-only preview ──────────────────────────────────

describe('A: the footer names tomorrow\'s tip on every tip', () => {
  it('every tip but the last names the next one in the registry, ready or not; the last says it is the last', () => {
    for (let n = 1; n <= TIPS.length; n++) {
      openTip(n);
      if (n < TIPS.length) {
        const next = TIPS[n];
        expect(present(screen.queryByTestId('tip-tomorrow'), `tip ${n} tomorrow`).textContent, `tip ${n}`)
          .toBe(t('tips.tomorrow', { what: t(next.teaserKey) }));
        expect(present(screen.queryByTestId('tip-tomorrow-link'), `tip ${n} link`).tagName).toBe('BUTTON');
        expect(screen.queryByTestId('tip-last')).toBeNull();
      } else {
        expect(screen.queryByTestId('tip-tomorrow')).toBeNull();
        expect(present(screen.queryByTestId('tip-last'), 'last').textContent).toBe(t('tips.lastTip'));
      }
      cleanup();
    }
  });

  it('the link opens tomorrow\'s tip as a read-only preview in the reader, and delivers nothing', () => {
    useLifecycleStore.setState({ rows: [tipRow(2)], openId: 'tip:2' });
    render(<LifecycleMessageView onOpenBilling={vi.fn()} onOpenSettings={vi.fn()} />);
    const layout = S().layoutMode;
    fireEvent.click(screen.getByTestId('tip-tomorrow-link'));
    expect(screen.getByRole('heading', { name: t('tips.t3.title') })).toBeTruthy();
    expect(present(screen.queryByTestId('tip-peek'), 'peek note').textContent).toContain(t('tips.peek.note'));
    expect(useLifecycleStore.getState().peek).toBe(3);
    // Read-only: its options change nothing.
    const other = layout === 'two-column' ? 'three-column' : 'two-column';
    fireEvent.click(present(option('layoutMode', other), 'option'));
    expect(S().layoutMode).toBe(layout);
    // Nothing delivered, nothing marked.
    expect(useLifecycleStore.getState().rows.map((r) => r.id)).toEqual(['tip:2']);
    expect(api.lifecycleMarkSeen).not.toHaveBeenCalled();
    // Back returns to the tip it came from.
    fireEvent.click(screen.getByTestId('tip-peek-back'));
    expect(screen.getByRole('heading', { name: t('tips.t2.title') })).toBeTruthy();
    expect(useLifecycleStore.getState().peek).toBeNull();
    expect(useLifecycleStore.getState().openId).toBe('tip:2');
  });

  it('a preview can be opened with no tip open, and closing the reader ends it', () => {
    useLifecycleStore.getState().peekTip(7);
    render(<LifecycleMessageView onOpenBilling={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByRole('heading', { name: t('tips.t7.title') })).toBeTruthy();
    expect(screen.queryByTestId('tip-peek-back')).toBeNull();
    fireEvent.click(screen.getByTestId('lifecycle-message-close'));
    expect(useLifecycleStore.getState()).toMatchObject({ peek: null, openId: null });
  });
});

// ── B: the outline on what the option changes ───────────────────────────────────────────────────

describe('B: the sample outlines the part the option changes', () => {
  const noReaderRing = (win) => expect(win.querySelector('[data-testid="mini-reader"] .ring-mail-accent')).toBeNull();

  it('tip 2: the folder area, never the open email; Tabs fits its chips and names the rest "More folders"', () => {
    openTip(2);
    for (const value of ['tabs', 'shared', 'tree']) {
      const win = mini('sidebarFolders', value);
      const focus = focusOf(win);
      expect(focus, value).toHaveLength(1);
      expect(focus[0].dataset.part, value).toBe(value === 'tabs' ? 'folders' : 'sidebar');
      expect(focus[0].textContent, value).toContain(t('tips.changesHere'));
      noReaderRing(win);
    }
    const strip = present(mini('sidebarFolders', 'tabs').querySelector('[data-testid="mini-folder-tabs"]'), 'chips');
    // The chip row and the list's header above it: the label sits in the header, where there is room.
    expect(strip.parentElement.querySelector(':scope > [data-testid="mini-focus"]'), 'the chip row is outlined').not.toBeNull();
    expect(mini('sidebarFolders', 'shared').querySelector('[data-testid="mini-sidebar"] [data-testid="mini-focus"]')).not.toBeNull();
    const chips = strip.querySelectorAll('.folder-tab');
    expect(chips.length).toBeLessThanOrEqual(2);
    const folders = 4; // Inbox, Sent, Archive, Clients
    expect(present(strip.querySelector('[data-testid="mini-folder-more"]'), 'more').textContent)
      .toBe(t('sidebar.moreFolders', { count: folders - chips.length }));
  });

  it('tip 2: the "Changes here" label has its own room under the folders, never over the last one', () => {
    openTip(2);
    const sidebars = [...document.querySelectorAll('[data-testid="mini-sidebar"]')]
      .filter((el) => el.querySelector('[data-testid="mini-focus"]'));
    expect(sidebars.length).toBeGreaterThan(0);
    for (const sidebar of sidebars) expect(parseInt(sidebar.style.paddingBottom, 10)).toBeGreaterThanOrEqual(22);
  });

  it('tip 3: the reader; tip 4: the conversation\'s rows; tip 11: the list', () => {
    openTip(3);
    for (const value of ['three-column', 'two-column']) {
      const [focus] = focusOf(mini('layoutMode', value));
      expect(present(focus, value).dataset.part).toBe('reader');
    }
    cleanup();
    useMailStore.setState({ sortedEmails: [
      mail(1, { subject: 'Re: Plans', inReplyTo: '<m2@example.com>', references: ['<m2@example.com>'] }),
      mail(2, { subject: 'Plans' }), mail(3),
    ] });
    openTip(4);
    for (const value of ['grouped', 'expandable', 'flat']) {
      const win = mini('threadMode', value);
      const [focus] = focusOf(win);
      expect(present(focus, value).dataset.part).toBe('rows');
      noReaderRing(win);
    }
    cleanup();
    openTip(11);
    const [focus] = focusOf(mini('emailListStyle', 'compact'));
    expect(present(focus, 'list').dataset.part).toBe('list');
  });

  it('tips 7 and 8: the row that changes', () => {
    openTip(7);
    const win7 = mini('swipeLeftAction', 'archive');
    expect(focusOf(win7).map((f) => f.dataset.part)).toEqual(['row']);
    noReaderRing(win7);
    cleanup();
    openTip(8);
    const win8 = mini('markAsReadMode', 'auto');
    expect(focusOf(win8).map((f) => f.dataset.part)).toEqual(['row']);
    noReaderRing(win8);
  });
});

// ── C: your own colours ─────────────────────────────────────────────────────────────────────────

describe('C: tip 5 offers your own colours', () => {
  it('a "Your own" colour set whose card holds the app\'s custom colour editor, its window in those colours', () => {
    useThemeStore.setState({ theme: 'dark', palette: 'indigo' });
    openTip(5);
    toTab('palette');
    const card = cardOf('palette', 'custom');
    expect(option('palette', 'custom').textContent).toContain(t('tips.t5.yourOwn'));
    const editor = present(card.querySelector('[data-testid="custom-palette-editor"]'), 'editor');
    expect(editor.closest('button')).toBeNull();
    expect(mini('palette', 'custom').dataset).toMatchObject({ palette: 'custom', theme: 'dark' });
    const swatch = () => present(previewOf('palette', 'custom').querySelector('[data-testid="palette-swatch"][data-token="accent"]'), 'accent swatch');
    expect(swatch().dataset.hex).toBe(customTokens(useThemeStore.getState().customPalette, 'dark').accent);
    // An edit reaches the store and the window follows it.
    const accent = within(editor).getByLabelText(t('settings.colors.colorOf', { name: t('settings.colors.seedAccent') }));
    fireEvent.change(accent, { target: { value: '#ff3366' } });
    expect(useThemeStore.getState().customPalette.dark.seed.accent).toBe('#ff3366');
    expect(swatch().dataset.hex).toBe('#ff3366');
  });

  it('choosing it sets the custom palette; Reset puts the palette back and keeps the colours', () => {
    openTip(5);
    toTab('palette');
    fireEvent.click(option('palette', 'custom'));
    expect(useThemeStore.getState().palette).toBe('custom');
    const editor = cardOf('palette', 'custom').querySelector('[data-testid="custom-palette-editor"]');
    fireEvent.change(within(editor).getByLabelText(t('settings.colors.colorOf', { name: t('settings.colors.seedAccent') })), { target: { value: '#11aa55' } });
    fireEvent.click(screen.getByTestId('tip-reset'));
    expect(useThemeStore.getState().palette).toBe(useThemeStore.getInitialState().palette);
    expect(useThemeStore.getState().customPalette[useThemeStore.getState().theme === 'light' ? 'light' : 'dark'].seed.accent).toBe('#11aa55');
  });
});

// ── D: tip 6 ────────────────────────────────────────────────────────────────────────────────────

describe('D: tip 6 is a big playground with a "try it" card and the button colours', () => {
  const readerButton = (preset, action) => present(mini('quickActionPreset', preset)
    .querySelector(`[data-testid="mini-reader"] [data-quick-action="${action}"]`), `${preset} reader ${action}`);
  const colourOf = (button) => button.style.getPropertyValue('--quick-action-color');

  it('says what to do above the options, with a pointer that shows where', () => {
    openTip(6);
    const card = present(screen.queryByTestId('tip-try'), 'try card');
    expect(card.textContent).toContain(t('tips.t6.try'));
    expect(card.querySelector('[data-testid="tip-try-pointer"]')).not.toBeNull();
    const first = document.querySelector('[data-testid="tip-card"]');
    expect(card.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('draws each playground the whole card wide, no sidebar, with a tall open email', () => {
    openTip(6);
    const win = mini('quickActionPreset', 'gmail');
    expect(win.querySelector('[data-testid="mini-sidebar"]')).toBeNull();
    expect(parseInt(win.querySelector('[data-testid="mini-reader"]').style.height, 10)).toBeGreaterThanOrEqual(240);
  });

  it('offers the button colours Settings has, and the playground buttons follow the choice', () => {
    openTip(6);
    toTab('quickActionPalette');
    const group = present(document.querySelector('[data-testid="tip-group"][data-setting="quickActionPalette"]'), 'colours group');
    expect(tab(t('tips.t6.coloursIntro')).getAttribute('aria-selected')).toBe('true');
    expect([...group.querySelectorAll('[data-testid="tip-option"]')].map((o) => o.dataset.value)).toEqual(['neutral', 'semantic', 'custom']);
    fireEvent.click(option('quickActionPalette', 'semantic'));
    expect(normalizeQuickActions(S().quickActions).defaults.row.palette).toBe('semantic');
    toTab('quickActionPreset');
    expect(colourOf(readerButton('gmail', 'archive'))).not.toBe('');
    toTab('quickActionPalette');
    fireEvent.click(option('quickActionPalette', 'neutral'));
    const { defaults } = normalizeQuickActions(S().quickActions);
    expect([defaults.row.palette, defaults.reader.palette, defaults.selection.palette]).toEqual(['neutral', 'neutral', 'neutral']);
    toTab('quickActionPreset');
    expect(colourOf(readerButton('gmail', 'archive'))).toBe('');
    // The preset stays picked whatever the colours.
    expect(option('quickActionPreset', 'mailvault').getAttribute('aria-pressed')).toBe('true');
  });

  it('custom colours: a colour per button, and the playground draws it', () => {
    openTip(6);
    toTab('quickActionPalette');
    const card = cardOf('quickActionPalette', 'custom');
    const archive = present(card.querySelector('[data-testid="button-colour"][data-action="archive"]'), 'archive colour');
    fireEvent.change(archive, { target: { value: '#ff0000' } });
    const { defaults } = normalizeQuickActions(S().quickActions);
    expect(defaults.row.palette).toBe('custom');
    expect(defaults.row.entries.find((e) => e.action === 'archive').color).toBe('#ff0000');
    toTab('quickActionPreset');
    expect(colourOf(readerButton('thunderbird', 'archive'))).toBe('#ff0000');
  });

  it('a preset picked here keeps the colours picked here', () => {
    openTip(6);
    toTab('quickActionPalette');
    fireEvent.click(option('quickActionPalette', 'semantic'));
    toTab('quickActionPreset');
    fireEvent.click(option('quickActionPreset', 'gmail'));
    expect(normalizeQuickActions(S().quickActions).defaults.row.palette).toBe('semantic');
    expect(option('quickActionPreset', 'gmail').getAttribute('aria-pressed')).toBe('true');
    toTab('quickActionPalette');
    expect(option('quickActionPalette', 'semantic').getAttribute('aria-pressed')).toBe('true');
  });
});

// ── E: a real swipe on tip 7 ────────────────────────────────────────────────────────────────────

describe('E: tip 7\'s sample row follows a real swipe and a drag', () => {
  const surface = (setting, value) => present(mini(setting, value).querySelector('[data-testid="swipe-play"]'), 'swipe surface');
  const row = (setting, value) => mini(setting, value).querySelector('[data-testid="swipe-row"]');
  const px = (el) => Number((el.style.transform.match(/translateX\((-?[\d.]+)px\)/) || [])[1] ?? NaN);

  it('two fingers on the trackpad slide it with them, its backdrop under it, and it snaps back', () => {
    vi.useFakeTimers();
    openTip(7);
    const before = S().swipeLeftAction;
    const el = surface('swipeLeftAction', 'delete');
    // Fingers left: the page scrolls right (deltaX > 0).
    for (let i = 0; i < 4; i++) fireEvent.wheel(el, { deltaX: 25, deltaY: 0 });
    expect(px(row('swipeLeftAction', 'delete'))).toBeLessThan(-40);
    expect(within(mini('swipeLeftAction', 'delete')).getByTestId('swipe-backdrop').dataset.action).toBe('delete');
    act(() => { vi.advanceTimersByTime(SWIPE_RELEASE_MS + 50); });
    expect(row('swipeLeftAction', 'delete').style.transform).toMatch(/translateX\(0(px)?\)/);
    expect(S().swipeLeftAction).toBe(before);
  });

  it('a swipe the other way does not move a one-sided sample', () => {
    vi.useFakeTimers();
    openTip(7);
    const el = surface('swipeRightAction', 'star');
    for (let i = 0; i < 4; i++) fireEvent.wheel(el, { deltaX: 25, deltaY: 0 });
    const x = px(row('swipeRightAction', 'star'));
    expect(Number.isNaN(x) ? 0 : x).toBe(0);
  });

  it('a mouse drag slides it too, and it snaps back on release', () => {
    openTip(7);
    const el = surface('swipeRightAction', 'toggleRead');
    fireEvent.mouseDown(el, { clientX: 100, clientY: 10, button: 0 });
    fireEvent.mouseMove(window, { clientX: 160, clientY: 12 });
    expect(px(row('swipeRightAction', 'toggleRead'))).toBeGreaterThan(30);
    fireEvent.mouseUp(window, { clientX: 160, clientY: 12 });
    expect(row('swipeRightAction', 'toggleRead').style.transform).toMatch(/translateX\(0(px)?\)/);
    expect(S().swipeRightAction).toBe(useSettingsStore.getInitialState().swipeRightAction);
  });
});

// ── F: tip 9's Undo and Reset sample ───────────────────────────────────────────────────────────

describe('F: tip 9 can be undone and reset', () => {
  const toast = (value) => present(previewOf('sendDelay', value).querySelector('[data-testid="undo-send-sample"]'), `toast ${value}`);

  it('Undo stops the sample send and says Not sent; Reset sample starts the countdown again', () => {
    vi.useFakeTimers();
    openTip(9);
    const before = S().sendDelay;
    act(() => { vi.advanceTimersByTime(3000); });
    expect(toast(15).textContent).toContain(t('common.secondCount', { count: 12 }));
    fireEvent.click(present(toast(15).querySelector('[data-testid="undo-send-undo"]'), 'undo'));
    expect(toast(15).textContent).toContain(t('tips.t9.notSent'));
    act(() => { vi.advanceTimersByTime(30000); });
    expect(toast(15).textContent).toContain(t('tips.t9.notSent'));
    expect(toast(15).querySelector('[data-testid="undo-send-undo"]')).toBeNull();
    fireEvent.click(present(previewOf('sendDelay', 15).querySelector('[data-testid="sample-reset"]'), 'reset sample'));
    expect(toast(15).textContent).toContain(t('common.secondCount', { count: 15 }));
    expect(toast(15).querySelector('[data-testid="undo-send-undo"]')).not.toBeNull();
    expect(S().sendDelay).toBe(before);
  });

  it('every option has its Reset sample, the instant one too', () => {
    openTip(9);
    for (const value of [0, 15, 30, 60]) {
      expect(previewOf('sendDelay', value).querySelector('[data-testid="sample-reset"]').textContent, String(value)).toBe(t('tips.t6.resetSample'));
    }
  });
});

// ── G: tip 11's text ────────────────────────────────────────────────────────────────────────────

describe('G: tip 11 shows the same wordy messages in every tab', () => {
  const LONG = 'The quarterly figures are in and they look better than we hoped. Revenue is up on every line, '
    + 'costs are flat, and the second chart now has last year next to it so the comparison is easy to read.';
  const MID = 'A medium note about the venue for Saturday, the time and who is bringing what to the table.';
  const ROWS = [
    mail(1, { subject: 'No text here' }),
    mail(2, { subject: 'Short one', snippet: 'Hi' }),
    mail(3, { subject: 'Long preview', previewText: LONG }),
    mail(4, { subject: 'Long snippet', previewText: 'Short preview', snippet: `${LONG} Snippet` }),
    mail(5, { subject: 'Long five', previewText: `${LONG} Five` }),
    mail(6, { subject: 'Long six', snippet: `${LONG} Six` }),
    mail(7, { subject: 'Medium', previewText: MID }),
  ];
  const uids = (win) => [...win.querySelectorAll('[data-testid="email-row"]')].map((r) => r.dataset.uid);

  it('names the tab Message preview', () => {
    expect(en['tips.t11.previewTab']).toBe('Message preview');
  });

  it('picks the messages with the most text, in list order, the same in all three tabs', () => {
    useMailStore.setState({ sortedEmails: ROWS });
    openTip(11);
    const want = ['3', '4', '5', '6', '7'];
    expect(uids(mini('emailListStyle', 'compact'))).toEqual(want);
    fireEvent.click(tab(t('tips.t11.densityIntro')));
    expect(uids(mini('listDensity', 'compact'))).toEqual(want);
    fireEvent.click(tab(t('tips.t11.previewTab')));
    for (const lines of [0, 1, 2, 3]) expect(uids(mini('listPreviewLines', lines)), String(lines)).toEqual(want);
  });

  it('draws each row\'s longest text up to the option\'s lines, and never makes text up', () => {
    useMailStore.setState({ sortedEmails: ROWS });
    openTip(11);
    fireEvent.click(tab(t('tips.t11.previewTab')));
    const win = mini('listPreviewLines', 3);
    const snippetOf = (uid) => win.querySelector(`[data-testid="email-row"][data-uid="${uid}"]`)?.closest('[data-testid="mini-row"]').querySelector('[data-testid="row-snippet"]');
    expect(present(snippetOf('4'), 'uid 4').textContent).toContain('Snippet');
    expect(snippetOf('4').style.WebkitLineClamp).toBe('3');
    expect(snippetOf('7').textContent).toBe(MID);
    expect(mini('listPreviewLines', 0).querySelector('[data-testid="row-snippet"]')).toBeNull();
    // A mailbox with little text shows what it has.
    cleanup();
    useMailStore.setState({ sortedEmails: [mail(1), mail(2, { snippet: 'Hi' })] });
    openTip(11);
    fireEvent.click(tab(t('tips.t11.previewTab')));
    const small = mini('listPreviewLines', 3);
    const texts = [...small.querySelectorAll('[data-testid="row-snippet"]')].map((s) => s.textContent);
    expect(texts).toEqual(['Hi']);
  });
});

// ── H: tip 12 explains backups ──────────────────────────────────────────────────────────────────

describe('H: tip 12 says what a backup is', () => {
  it('explains it, links back to tip 1, and says nothing of Premium to a Premium user', () => {
    openTip(12);
    expect(present(screen.queryByTestId('tip-backup-what'), 'explainer').textContent).toBe(t('tips.t12.what'));
    fireEvent.click(present(screen.queryByTestId('tip-remind-tip1'), 'remind link'));
    expect(screen.getByTestId('tip-remind-tip1').textContent).toBe(t('tips.t12.remind'));
    expect(useLifecycleStore.getState().peek).toBe(1);
    expect(screen.queryByTestId('tip-premium-nudge')).toBeNull();
  });

  it('a free user gets a gentle line and the plans in the tip (round 3); a schedule picked waits for Premium', () => {
    useSettingsStore.setState({ billingProfile: null });
    openTip(12);
    const nudge = present(screen.queryByTestId('tip-premium-nudge'), 'nudge');
    expect(nudge.textContent).toContain(t('tips.t12.premiumNudge'));
    // The plans are the way to Premium here, so no See Premium beside them.
    expect(within(nudge).queryByTestId('tip-see-premium')).toBeNull();
    expect(screen.queryByTestId('lifecycle-offer')).not.toBeNull();
    fireEvent.click(option('backupSchedule', 'daily'));
    expect(S()).toMatchObject({ pendingBackupSchedule: 'daily', backupGlobalEnabled: false });
  });
});

// ── I: the quiz keeps its size ──────────────────────────────────────────────────────────────────

describe('I: the quiz never jumps', () => {
  const choice = (value) => document.querySelector(`[data-testid="quiz-choice"][data-value="${value}"]`);
  const samples = () => [...screen.getByTestId('quiz-preview').querySelectorAll('[data-testid="quiz-sample"]')];

  it('holds every answer\'s sample in one place, showing one: a hover swaps which, never the size', () => {
    render(<TipsQuiz onClose={vi.fn()} />);
    const first = samples();
    expect(first.map((s) => s.dataset.value)).toEqual(['tabs', 'shared', 'tree']);
    const visible = () => samples().filter((s) => s.dataset.shown === 'true').map((s) => s.dataset.value);
    expect(visible()).toEqual(['tabs']);
    for (const s of first.filter((x) => x.dataset.shown !== 'true')) {
      expect(s.style.visibility).toBe('hidden');
      expect(s.getAttribute('aria-hidden')).toBe('true');
    }
    fireEvent.mouseEnter(choice('tree'));
    expect(visible()).toEqual(['tree']);
    // The same samples, not new ones: nothing is mounted or dropped on hover.
    expect(samples()).toEqual(first);
    fireEvent.mouseLeave(choice('tree'));
    expect(visible()).toEqual(['tabs']);
  });

  it('keeps the dialog one height on every question', () => {
    render(<TipsQuiz onClose={vi.fn()} />);
    const heights = [];
    for (let i = 0; i < 6; i++) {
      const body = screen.getByTestId('quiz-body');
      // A fixed height (`h-[...]`), not a cap (`max-h-[...]`).
      heights.push(body.className.split(/\s+/).find((c) => c.startsWith('h-[')));
      if (i < 5) fireEvent.click(screen.getByTestId('quiz-next'));
    }
    expect(heights[0]).toBeTruthy();
    expect(new Set(heights).size).toBe(1);
  });
});
