// @vitest-environment jsdom
//
// The owner's third round on the daily tips: the tabs are a capsule a person can
// see; tip 2's "More folders" opens the real folder panel in the sample; the
// "Changes here" outline follows the rounded corners it sits in; tip 4's sample
// folds and unfolds its conversation; tips 5 and 6 are tabs; tip 6's wheel
// closes on any click; tip 11's list is as narrow as a real one, so three lines
// of text show; the quiz's sample region keeps one height.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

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
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { TIPS } = await import('../../../data/tips.js');
const { TipMessageView } = await import('../TipMessageView');
const { TipsQuiz } = await import('../TipsQuiz');
const { SettingsTabs } = await import('../../ui/SettingsTabs');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const mail = (uid, extra = {}) => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@example.com>`,
  subject: `Subject ${uid}`, from: { name: `Sender ${uid}`, address: `s${uid}@example.com` },
  date: new Date(Date.UTC(2026, 11, 1, 20 - uid)).toISOString(), flags: ['\\Seen'],
  isArchived: false, source: 'server', ...extra,
});
// A conversation of three and two loose messages.
const OWN = [
  mail(1, { subject: 'Re: Quarterly numbers', messageId: '<q3@example.com>', inReplyTo: '<q2@example.com>', references: ['<q1@example.com>', '<q2@example.com>'] }),
  mail(2, { subject: 'Re: Quarterly numbers', messageId: '<q2@example.com>', inReplyTo: '<q1@example.com>', references: ['<q1@example.com>'] }),
  mail(3, { subject: 'Weekend plans', from: { name: 'Mara Lind', address: 'mara@example.com' } }),
  mail(4, { subject: 'Quarterly numbers', messageId: '<q1@example.com>' }),
  mail(5, { subject: 'Invoice 114', from: { name: 'Ravi Mehta', address: 'ravi@example.com' } }),
];
const MAILBOXES = [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
  { path: 'Archive', name: 'Archive', specialUse: '\\Archive' }, { path: 'Clients', name: 'Clients' }, { path: 'Receipts', name: 'Receipts' }];

const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const option = (setting, value) => document.querySelector(`[data-testid="tip-option"][data-setting="${setting}"][data-value="${value}"]`);
const cardOf = (setting, value) => present(option(setting, value), `${setting}=${value}`).closest('[data-testid="tip-card"]');
const previewOf = (setting, value) => present(cardOf(setting, value).querySelector('[data-testid="tip-preview"]'), `${setting}=${value} preview`);
const mini = (setting, value) => present(previewOf(setting, value).querySelector('[data-testid="mini-workspace"]'), `${setting}=${value} window`);
const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent);

function openTip(n, onOpenSettings = vi.fn()) {
  return render(<TipMessageView row={tipRow(n)} tip={TIPS[n - 1]} onOpenSettings={onOpenSettings} />);
}

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null });
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: OWN, emails: OWN, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: MAILBOXES, selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

// ── 1: the capsule tabs ─────────────────────────────────────────────────────────────────────────

describe('1: a lesson\'s tabs are a capsule', () => {
  it('draws the tab row as one capsule with a raised pill on the open tab', () => {
    openTip(11);
    const list = screen.getByRole('tablist');
    expect(list.dataset.variant).toBe('capsule');
    expect(list.className).toContain('settings-tabs-capsule');
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    for (const tab of tabs) expect(tab.className).toContain('settings-tab-pill');
  });

  it('moves with the arrows, Home and End, as Settings\' tabs do', () => {
    openTip(11);
    const tabs = () => screen.getAllByRole('tab');
    const selected = () => tabs().findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
    fireEvent.keyDown(tabs()[0], { key: 'ArrowRight' });
    expect(selected()).toBe(1);
    expect(document.activeElement).toBe(tabs()[1]);
    fireEvent.keyDown(tabs()[1], { key: 'End' });
    expect(selected()).toBe(2);
    fireEvent.keyDown(tabs()[2], { key: 'ArrowRight' });
    expect(selected()).toBe(0);
    fireEvent.keyDown(tabs()[0], { key: 'ArrowLeft' });
    expect(selected()).toBe(2);
    fireEvent.keyDown(tabs()[2], { key: 'Home' });
    expect(selected()).toBe(0);
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(tabs()[0].id);
  });

  it('leaves Settings\' own tab row as it is', () => {
    render(<SettingsTabs tabs={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]} value="a" onChange={vi.fn()} label="x"><p>x</p></SettingsTabs>);
    const list = screen.getByRole('tablist');
    expect(list.className).toBe('settings-tabs');
    expect(list.dataset.variant).toBeUndefined();
  });
});

// ── 2: tip 2's folder panel and the rounded outline ─────────────────────────────────────────────

describe('2: tip 2\'s "More folders" opens the folder panel in the sample', () => {
  const tabsWindow = () => mini('sidebarFolders', 'tabs');
  const more = () => present(tabsWindow().querySelector('[data-testid="mini-folder-more"]'), 'more');
  const panel = () => tabsWindow().querySelector('[data-testid="mini-folder-panel"]');

  it('opens the panel the real "..." opens, with every folder, inside the sample, and picks nothing', () => {
    useSettingsStore.setState({ sidebarFolders: 'shared' });
    openTip(2);
    expect(more().tagName).toBe('BUTTON');
    expect(more().getAttribute('aria-expanded')).toBe('false');
    expect(panel()).toBeNull();
    fireEvent.click(more());
    const open = present(panel(), 'panel');
    expect(open.getAttribute('role')).toBe('dialog');
    expect(open.className).toContain('folder-tabs-panel');
    expect(more().getAttribute('aria-expanded')).toBe('true');
    const paths = [...open.querySelectorAll('[data-testid="folder-row"]')].map((row) => row.dataset.path);
    expect(paths).toEqual(expect.arrayContaining(MAILBOXES.map((box) => box.path)));
    // Opening it in the sample is not picking Tabs.
    expect(S().sidebarFolders).toBe('shared');
  });

  it('a folder in it closes it and opens nothing; the close button, Escape and a click outside close it too', () => {
    openTip(2);
    const expanded = S().expandedFolders;
    fireEvent.click(more());
    fireEvent.click(present(panel(), 'panel').querySelector('[data-testid="folder-row"][data-path="Clients"]'));
    expect(panel()).toBeNull();
    expect(useMailStore.getState().activeMailbox).toBe('INBOX');
    expect(S().expandedFolders).toBe(expanded);

    fireEvent.click(more());
    fireEvent.click(within(panel()).getByRole('button', { name: t('sidebar.closeFolderList') }));
    expect(panel()).toBeNull();

    fireEvent.click(more());
    fireEvent.keyDown(panel(), { key: 'Escape' });
    expect(panel()).toBeNull();

    fireEvent.click(more());
    fireEvent.pointerDown(document.body);
    expect(panel()).toBeNull();
  });
});

describe('2: the outline follows the rounded corners it sits in', () => {
  // The window is rounded 10px inside a 1px border; the ring sits 2px in.
  const CORNER = '7px';
  const corners = (ring) => ({
    tl: ring.style.borderTopLeftRadius, tr: ring.style.borderTopRightRadius,
    br: ring.style.borderBottomRightRadius, bl: ring.style.borderBottomLeftRadius,
  });
  const rings = () => [...document.querySelectorAll('[data-testid="mini-focus"]')];
  const roundAndInset = (ring, what) => {
    for (const side of ['top', 'right', 'bottom', 'left']) expect(ring.style[side], `${what} ${side}`).toBe('2px');
    for (const [corner, radius] of Object.entries(corners(ring))) expect(parseFloat(radius), `${what} ${corner}`).toBeGreaterThan(0);
  };

  it('is inset and rounded on every corner wherever it is drawn (tips 2, 3, 4, 7, 8, 11)', () => {
    for (const n of [2, 3, 4, 7, 8, 11]) {
      openTip(n);
      expect(rings().length, `tip ${n}`).toBeGreaterThan(0);
      for (const ring of rings()) roundAndInset(ring, `tip ${n} ${ring.dataset.part}`);
      cleanup();
    }
  });

  it('takes the window\'s own corners where it meets them: the sidebar\'s left ones', () => {
    openTip(2);
    const ring = present(mini('sidebarFolders', 'shared').querySelector('[data-testid="mini-sidebar"] [data-testid="mini-focus"]'), 'ring');
    const { tl, bl, tr, br } = corners(ring);
    expect([tl, bl]).toEqual([CORNER, CORNER]);
    expect(parseFloat(tr)).toBeLessThan(parseFloat(CORNER));
    expect(parseFloat(br)).toBeLessThan(parseFloat(CORNER));
  });
});

// ── 3: tip 4 folds and unfolds ──────────────────────────────────────────────────────────────────

describe('3: tip 4\'s expandable sample folds and unfolds its conversation', () => {
  it('the chevron folds the replies away and brings them back, in the sample only', () => {
    useSettingsStore.setState({ threadMode: 'grouped' });
    openTip(4);
    const win = () => mini('threadMode', 'expandable');
    const members = () => win().querySelectorAll('[data-testid="thread-member-row"]');
    const chevron = () => present(win().querySelector('[data-testid="mini-conversation"] button[aria-expanded]'), 'chevron');
    expect(win().hasAttribute('inert')).toBe(false);
    const shown = members().length;
    expect(shown).toBeGreaterThan(1);
    expect(chevron().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(chevron());
    expect(members()).toHaveLength(0);
    expect(chevron().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(chevron());
    expect(members()).toHaveLength(shown);
    // They come back with the list's own fade.
    for (const member of members()) expect(member.className).toContain('row-appear');
    expect(S().threadMode).toBe('grouped');
  });
});

// ── 4 and 5: tips 5 and 6 are tabs ──────────────────────────────────────────────────────────────

describe('4: tip 5 is three tabs', () => {
  it('Light or dark, Color set and App icon; Your own sits in Color set', () => {
    expect(TIPS[4].tabs).toBe(true);
    openTip(5);
    expect(tabNames()).toEqual([t('tips.t5.themeIntro'), t('tips.t5.paletteIntro'), t('settings.icons.title')]);
    expect(option('theme', 'dark')).not.toBeNull();
    expect(option('palette', 'custom')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: t('tips.t5.paletteIntro') }));
    expect(option('palette', 'custom')).not.toBeNull();
    expect(option('theme', 'dark')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: t('settings.icons.title') }));
    expect(document.querySelectorAll('[data-testid="tip-option"][data-setting="appIcon"]').length).toBeGreaterThan(1);
  });
});

describe('5: tip 6 is two tabs, and its wheel closes on any click', () => {
  it('Buttons and Button colors', () => {
    expect(TIPS[5].tabs).toBe(true);
    openTip(6);
    expect(tabNames()).toEqual([t('tips.t6.buttonsTab'), t('tips.t6.coloursIntro')]);
    expect(option('quickActionPalette', 'semantic')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: t('tips.t6.coloursIntro') }));
    expect(option('quickActionPalette', 'semantic')).not.toBeNull();
  });

  const openWheel = () => {
    const sample = mini('quickActionPreset', 'mailvault');
    const trigger = present(sample.querySelector('[data-testid="mini-row"][data-selected="true"] .quick-actions-trigger'), 'trigger');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    return trigger;
  };

  it('a click anywhere outside the wheel closes it, and picks nothing', () => {
    openTip(6);
    const preset = S().quickActions;
    const trigger = openWheel();
    // Popover's backdrop catches the click outside.
    const backdrop = present([...document.body.querySelectorAll('div.fixed.inset-0')].pop(), 'backdrop');
    fireEvent.click(backdrop);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(S().quickActions).toBe(preset);
  });

  it('Escape closes it, and so does choosing an action', () => {
    openTip(6);
    const trigger = openWheel();
    fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    openWheel();
    const menu = present(document.querySelector('[role="menu"]'), 'menu');
    const action = present(menu.querySelector('[data-quick-action]'), 'an action');
    fireEvent.click(action);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });
});

// ── 6: tip 11's three lines ─────────────────────────────────────────────────────────────────────

describe('6: tip 11\'s list is as narrow as the real one, so three lines of text show', () => {
  it('draws the list beside the open email, at the list\'s width, the rows clamped to the option\'s lines', () => {
    useMailStore.setState({ sortedEmails: [mail(1, { previewText: 'x '.repeat(110) }), mail(2, { snippet: 'y '.repeat(100) })] });
    openTip(11);
    fireEvent.click(screen.getByRole('tab', { name: t('tips.t11.previewTab') }));
    const win = mini('listPreviewLines', 3);
    expect(win.dataset.layout).toBe('beside');
    expect(win.querySelector('[data-testid="mini-sidebar"]')).toBeNull();
    expect(win.querySelector('[data-testid="mini-reader"]')).not.toBeNull();
    const list = win.querySelector('[data-testid="mini-list"]');
    expect(list.style.width).toBe('62%');
    for (const snippet of win.querySelectorAll('[data-testid="row-snippet"]')) expect(snippet.style.WebkitLineClamp).toBe('3');
    // The list is what changes: its outline.
    expect(list.querySelector(':scope > [data-testid="mini-focus"]')).not.toBeNull();
  });
});

// ── 9: the quiz's sample region keeps one height ────────────────────────────────────────────────

describe('9: the quiz\'s samples never jump', () => {
  it('keeps the sample region one pixel height on every question and every hover, with a steady scrollbar', () => {
    render(<TipsQuiz onClose={vi.fn()} />);
    const heights = new Set();
    for (let step = 0; step < 6; step++) {
      const body = screen.getByTestId('quiz-body');
      expect(body.className).toContain('[scrollbar-gutter:stable]');
      const region = () => screen.getByTestId('quiz-preview');
      heights.add(region().style.height);
      for (const choice of screen.getAllByTestId('quiz-choice')) {
        fireEvent.mouseEnter(choice.parentElement);
        heights.add(region().style.height);
        fireEvent.focus(choice);
        heights.add(region().style.height);
        fireEvent.blur(choice);
        fireEvent.mouseLeave(choice.parentElement);
        heights.add(region().style.height);
      }
      if (step < 5) fireEvent.click(screen.getByTestId('quiz-next'));
    }
    expect(heights.size).toBe(1);
    expect([...heights][0]).toMatch(/^\d+px$/);
  });

  it('each sample sits in that height, scaled to fit, never reflowing the region', () => {
    render(<TipsQuiz onClose={vi.fn()} />);
    const region = screen.getByTestId('quiz-preview');
    expect(region.style.overflow).toBe('hidden');
    const fit = present(region.querySelector('[data-testid="quiz-fit"]'), 'fit box');
    expect(fit.style.transformOrigin).toBe('top center');
    // Every answer's window is drawn as tall as the tallest (styles/tips.css reads the variable),
    // so moving between answers moves no frame edge.
    expect(fit.classList.contains('quiz-fit')).toBe(true);
    expect(fit.style.getPropertyValue('--quiz-window-h')).toMatch(/^\d+px$/);
  });
});

// ── 7: tip 12 is a Premium feature, with the plans in it ────────────────────────────────────────

describe('7: tip 12 says it is a Premium feature and sells it in place', () => {
  const badge = () => screen.queryByTestId('tip-premium-badge');

  it('says so at the top of the options, to everyone', () => {
    openTip(12);
    expect(present(badge(), 'badge').textContent).toContain(t('tips.premiumFeature'));
    const options = screen.getByTestId('tip-options');
    // Above the first option.
    expect(badge().compareDocumentPosition(option('backupSchedule', 'off')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(options.contains(badge())).toBe(true);
    // A Premium user has no plans to buy.
    expect(screen.queryByTestId('lifecycle-offer')).toBeNull();
  });

  it('shows a free user the plans, the yearly one the best offer; a plan opens checkout in Billing', () => {
    useSettingsStore.setState({ billingProfile: null });
    const onOpenSettings = vi.fn();
    openTip(12, onOpenSettings);
    const offer = present(screen.queryByTestId('lifecycle-offer'), 'plans');
    const yearly = within(offer).getByTestId('lifecycle-plan-yearly');
    expect(yearly.textContent).toContain(t('lifecycle.freeNudge.offer.bestOffer'));
    expect(within(offer).getByTestId('lifecycle-plan-monthly').textContent).not.toContain(t('lifecycle.freeNudge.offer.bestOffer'));
    fireEvent.click(within(offer).getByTestId('lifecycle-plan-monthly'));
    expect(S().billingPlanChoice).toBe('monthly');
    expect(onOpenSettings).toHaveBeenCalledWith({ tab: 'billing' });
  });

  it('a free user can pick a schedule: it is remembered, not switched on, and the card says when it will be', () => {
    useSettingsStore.setState({ billingProfile: null });
    openTip(12);
    const weekly = option('backupSchedule', 'weekly');
    expect(weekly.disabled).toBe(false);
    fireEvent.click(weekly);
    expect(S().pendingBackupSchedule).toBe('weekly');
    expect(S().backupGlobalEnabled).toBe(false);
    expect(option('backupSchedule', 'weekly').getAttribute('aria-pressed')).toBe('true');
    expect(present(screen.queryByTestId('tip-pending-schedule'), 'pending line').textContent).toBe(t('tips.t12.pending'));
    // Off forgets it.
    fireEvent.click(option('backupSchedule', 'off'));
    expect(S().pendingBackupSchedule).toBeNull();
    expect(screen.queryByTestId('tip-pending-schedule')).toBeNull();
  });

  it('turns backups on by itself once the purchase goes through', () => {
    useSettingsStore.setState({ billingProfile: null });
    openTip(12);
    fireEvent.click(option('backupSchedule', 'daily'));
    act(() => { S().setBillingProfile(PREMIUM); });
    expect(S()).toMatchObject({ backupGlobalEnabled: true, pendingBackupSchedule: null });
    expect(S().backupGlobalConfig.interval).toBe('daily');
    expect(option('backupSchedule', 'daily').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('lifecycle-offer')).toBeNull();
  });
});
