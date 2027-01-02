// @vitest-environment jsdom
//
// Tips 3, 4, 5 and 11 draw each option as a small app window over the
// person's own mail (MiniWorkspace): their accounts and folders, the list's
// three newest messages drawn by the list's own row, read-only, the first
// selected and open in the reader beside or below. The option drives the
// sample (where the reader sits, how a conversation shows, the rows' look,
// the colours); every other setting is the person's own. Nothing is made up
// for a real message: a conversation is a real one or a tagged Example.
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
const { listRowHeight } = await import('../../EmailRow');
const { customPaletteCss } = await import('../../../utils/customPalette');
const MiniWorkspaceModule = await import('../MiniWorkspace');
const { TIPS } = await import('../../../data/tips.js');
const { TipMessageView } = await import('../TipMessageView');

const S = () => useSettingsStore.getState();
const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const mail = (uid, extra = {}) => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@example.com>`,
  subject: `Subject ${uid}`, from: { name: `Sender ${uid}`, address: `s${uid}@example.com` },
  date: new Date(Date.UTC(2026, 11, 1, 20 - uid)).toISOString(), flags: ['\\Seen'],
  isArchived: false, source: 'server', ...extra,
});
// Newest first, as the list holds them; only the first has text of its own.
const OWN = [
  mail(1, { subject: 'Lunch with Joanna Kim', from: { name: 'Joanna Kim', address: 'jk@example.com' }, snippet: 'See you at noon' }),
  mail(2, { subject: 'Invoice 114', from: { name: 'Ravi Mehta', address: 'ravi@example.com' } }),
  mail(3, { subject: 'Weekend plans', from: { name: 'Mara Lind', address: 'mara@example.com' } }),
  mail(4, { subject: 'Older one', from: { name: 'Olu Ade', address: 'olu@example.com' } }),
];
// A real conversation: 6 answers 8, with another message between them in the list.
const THREADED = [
  mail(5, { subject: 'Newest alone', from: { name: 'Pia Novak', address: 'pia@example.com' } }),
  mail(6, { subject: 'Re: Cabin dates', from: { name: 'Theo Grant', address: 'theo@example.com' }, inReplyTo: '<m8@example.com>', references: '<m8@example.com>' }),
  mail(7, { subject: 'Unrelated', from: { name: 'Ana Cruz', address: 'ana@example.com' } }),
  mail(8, { subject: 'Cabin dates', from: { name: 'Mara Lind', address: 'mara@example.com' } }),
];

const openTip = (n) => render(<TipMessageView row={tipRow(n)} tip={TIPS[n - 1]} onOpenSettings={vi.fn()} />);
// A tip with `tabs` shows one group at a time: its tab opens the group first.
const showGroup = (setting) => {
  if (document.querySelector(`[data-testid="tip-group"][data-setting="${setting}"]`)) return;
  const group = TIPS.flatMap((tip) => tip.groups || []).find((g) => g.setting === setting);
  const tab = group?.tabKey ? screen.queryByRole('tab', { name: t(group.tabKey) }) : null;
  if (tab) fireEvent.click(tab);
};
const option = (setting, value) => {
  showGroup(setting);
  return document.querySelector(`[data-testid="tip-option"][data-setting="${setting}"][data-value="${value}"]`);
};
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const sampleOf = (setting, value) => present(
  present(option(setting, value), `${setting}=${value}`).closest('[data-testid="tip-card"]').querySelector('[data-testid="mini-workspace"]'),
  `mini workspace of ${setting}=${value}`,
);
const anchors = (sample) => [...sample.querySelectorAll('[data-testid="mini-row"]')];
const rowsOf = (sample) => [...sample.querySelectorAll('[data-testid="email-row"]')];

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useMailStore.setState({
    accounts: [{ id: 'acct-0', email: 'work@example.com', name: 'Work Desk' }, { id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: OWN, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
      { path: 'Archive', name: 'Archive', specialUse: '\\Archive' }],
    selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(() => cleanup());

describe('the mini workspace', () => {
  it('draws the three newest messages with the list\'s own row, anchored, the first selected', () => {
    openTip(3);
    const sample = sampleOf('layoutMode', 'three-column');
    const shown = anchors(sample);
    expect(shown).toHaveLength(3);
    expect(shown.map((a) => a.querySelector('[data-testid="email-row"]')?.dataset.uid)).toEqual(['1', '2', '3']);
    expect(shown.map((a) => a.dataset.selected)).toEqual(['true', 'false', 'false']);
    // The list's row is a virtual row: its anchor holds it in place at the list's own row height.
    expect(shown[0].style.position).toBe('relative');
    expect(shown[0].style.height).toBe(`${listRowHeight(true, 2, 'comfortable')}px`);
    // The real gutter and custody chip.
    expect(shown[0].querySelector('[data-testid="row-gutter"] [data-testid="row-state-slot"]')).not.toBeNull();
    expect(sample.querySelector('[data-testid="mini-list-header"]').textContent).toContain(t('sidebar.inbox'));
  });

  it('is read-only: a click on a row picks the option and opens nothing', () => {
    openTip(3);
    const sample = sampleOf('layoutMode', 'two-column');
    expect(sample.hasAttribute('inert')).toBe(true);
    fireEvent.click(rowsOf(sample)[0]);
    expect(useMailStore.getState().selectEmail).not.toHaveBeenCalled();
    expect(S().layoutMode).toBe('two-column');
  });

  it('opens the first message in the reader: subject, sender and date under an "Open email" line of its own', () => {
    openTip(3);
    const reader = present(sampleOf('layoutMode', 'three-column').querySelector('[data-testid="mini-reader"]'), 'reader');
    const label = present(reader.querySelector('[data-testid="mini-open-label"]'), 'open label');
    const subject = present(reader.querySelector('[data-testid="mini-subject"]'), 'subject');
    expect(label.textContent).toBe(t('tips.openEmail'));
    expect(subject.textContent).toBe('Lunch with Joanna Kim');
    expect(reader.querySelector('[data-testid="mini-sender"]').textContent).toContain('Joanna Kim');
    expect(reader.querySelector('[data-testid="mini-date"]').textContent).not.toBe('');
    // Its own line above the subject, never laid over it.
    expect(label.compareDocumentPosition(subject) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(label.contains(subject) || subject.contains(label)).toBe(false);
    expect(label.className).not.toMatch(/\babsolute\b/);
    expect(reader.querySelector('[data-testid="mini-snippet"]').textContent).toContain('See you at noon');
  });

  it('makes up no text for a message that has none', () => {
    useMailStore.setState({ sortedEmails: OWN.slice(1) });
    openTip(3);
    const samples = document.querySelectorAll('[data-testid="mini-workspace"]');
    expect(samples).toHaveLength(2);
    for (const sample of samples) {
      const reader = sample.querySelector('[data-testid="mini-reader"]');
      expect(reader.querySelector('[data-testid="mini-snippet"]')).toBeNull();
      expect(reader.querySelector('[data-testid="mini-no-preview"]').textContent).toBe(t('tips.noPreview'));
      expect(sample.textContent).not.toContain(t('listPreview.sample').slice(0, 20));
    }
  });

  it('shows the person\'s accounts, the open one selected, and its Inbox, Sent and Archive', () => {
    openTip(3);
    const sidebar = present(sampleOf('layoutMode', 'three-column').querySelector('[data-testid="mini-sidebar"]'), 'sidebar');
    const accounts = [...sidebar.querySelectorAll('[data-testid="mini-account"]')];
    expect(accounts.map((a) => a.textContent)).toEqual([expect.stringContaining('Work Desk'), expect.stringContaining('Ann Lee')]);
    expect(accounts.map((a) => a.dataset.selected)).toEqual(['false', 'true']);
    const folders = [...sidebar.querySelectorAll('[data-testid="mini-folder"]')].map((f) => f.textContent);
    expect(folders).toEqual([t('sidebar.inbox'), t('list.sent'), t('common.archiveFolder')]);
  });

  it('masks the names in names, subjects and text in privacy mode, as the list does', () => {
    const hydrated = vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true, peek: false, captureMask: false });
    setPrivacyDictionary(buildNameDictionary({ names: ['Joanna Kim', 'Ravi Mehta', 'Ann Lee', 'Work Desk'] }), { ready: true });
    try {
      for (const n of [3, 4, 5, 11]) {
        openTip(n);
        const samples = [...document.querySelectorAll('[data-testid="mini-workspace"]')];
        expect(samples.length, `tip ${n}`).toBeGreaterThan(0);
        for (const sample of samples) {
          expect(sample.textContent).not.toMatch(/Joanna|Kim|Ravi|Mehta|Ann Lee|Work Desk/);
        }
        cleanup();
      }
    } finally {
      usePrivacyStore.setState({ enabled: false });
      setPrivacyDictionary(null, { ready: false });
      hydrated.mockRestore();
    }
  });
});

describe('tip 3: where the open email shows', () => {
  it('beside the list, or under it with single-line rows', () => {
    openTip(3);
    const beside = sampleOf('layoutMode', 'three-column');
    const below = sampleOf('layoutMode', 'two-column');
    expect(beside.dataset.layout).toBe('beside');
    expect(below.dataset.layout).toBe('below');
    for (const row of rowsOf(below)) expect(row.classList.contains('row-compact')).toBe(false);
  });
});

describe('a list too narrow for one line', () => {
  it('draws two-line rows beside the reader and in the colour grid, as the real narrow list does', () => {
    useSettingsStore.setState({ emailListStyle: 'default' });
    openTip(3);
    for (const row of rowsOf(sampleOf('layoutMode', 'three-column'))) expect(row.classList.contains('row-compact')).toBe(true);
    cleanup();
    openTip(5);
    const grid = sampleOf('palette', 'teal');
    expect(grid.dataset.layout).toBe('below');
    for (const row of rowsOf(grid)) expect(row.classList.contains('row-compact')).toBe(true);
    cleanup();
    // Unless one line is the very option shown.
    openTip(11);
    for (const row of rowsOf(sampleOf('emailListStyle', 'default'))) expect(row.classList.contains('row-compact')).toBe(false);
  });
});

describe('tip 4: a real conversation, drawn the way each mode draws it', () => {
  it('grouped: one row with its count; expandable: the row and its messages; flat: one row per message', () => {
    useMailStore.setState({ sortedEmails: THREADED });
    openTip(4);
    const grouped = sampleOf('threadMode', 'grouped');
    expect(rowsOf(grouped)[0].dataset.threadCount).toBe('2');
    expect(grouped.querySelector('[data-testid="thread-member-row"]')).toBeNull();
    expect(grouped.querySelector('[data-testid="thread-expand"]')).toBeNull();
    expect(anchors(grouped)[0].dataset.selected).toBe('true');

    const expandable = sampleOf('threadMode', 'expandable');
    expect(rowsOf(expandable)[0].dataset.threadCount).toBe('2');
    expect(expandable.querySelector('[data-testid="thread-expand"]')).not.toBeNull();
    const members = [...expandable.querySelectorAll('[data-testid="thread-member-row"] [data-testid="email-row"]')].map((r) => r.dataset.uid);
    expect(members.sort()).toEqual(['6', '8']);

    const flat = sampleOf('threadMode', 'flat');
    expect(flat.querySelector('[data-thread-count]')).toBeNull();
    expect(rowsOf(flat).slice(0, 2).map((r) => r.dataset.uid)).toEqual(['6', '8']);

    // The conversation, never the unrelated rows, is what the reader opens.
    for (const sample of [grouped, expandable, flat]) {
      expect(sample.querySelector('[data-testid="mini-subject"]').textContent).toContain('Cabin dates');
    }
  });

  it('with no conversation of two, a tagged Example, never unrelated messages as one', () => {
    // Same subject, no headers, no "Re:": two different messages, not a conversation.
    useMailStore.setState({ sortedEmails: [...OWN.slice(0, 2), mail(11, { subject: 'Weekly' }), mail(12, { subject: 'Weekly' })] });
    openTip(4);
    for (const mode of ['grouped', 'expandable', 'flat']) {
      const sample = sampleOf('threadMode', mode);
      expect(sample.querySelector('[data-thread-count]'), mode).toBeNull();
      const example = anchors(sample).filter((a) => a.dataset.example === 'true');
      expect(example.length, mode).toBeGreaterThan(0);
      for (const a of example) {
        expect(a.querySelector('[data-testid="email-row"]'), mode).toBeNull();
        expect(a.textContent).toContain(t('tips.t1.example'));
      }
      // The person's own newest still follow it, as the list would show them.
      expect(rowsOf(sample).map((r) => r.dataset.uid)).toContain('1');
    }
    expect(sampleOf('threadMode', 'grouped').querySelector('[data-example="true"] [data-testid="mini-count"]').textContent).toBe('3');
    expect(sampleOf('threadMode', 'expandable').querySelectorAll('[data-example="true"]').length).toBe(4);
    expect(sampleOf('threadMode', 'flat').querySelectorAll('[data-example="true"]').length).toBe(3);
  });

  it('keeps the person\'s own layout', () => {
    useSettingsStore.setState({ layoutMode: 'two-column' });
    openTip(4);
    expect(sampleOf('threadMode', 'grouped').dataset.layout).toBe('below');
  });
});

describe('tip 11: the rows in each look', () => {
  it('two lines or one, the density and the preview lines reach the real rows', () => {
    openTip(11);
    for (const row of rowsOf(sampleOf('emailListStyle', 'compact'))) expect(row.classList.contains('row-compact')).toBe(true);
    for (const row of rowsOf(sampleOf('emailListStyle', 'default'))) expect(row.classList.contains('row-compact')).toBe(false);
    for (const row of rowsOf(sampleOf('listDensity', 'compact'))) expect(row.classList.contains('row-dense')).toBe(true);
    for (const row of rowsOf(sampleOf('listDensity', 'comfortable'))) expect(row.classList.contains('row-dense')).toBe(false);
    expect(sampleOf('listPreviewLines', 0).querySelector('[data-testid="row-snippet"]')).toBeNull();
    const two = sampleOf('listPreviewLines', 2);
    expect(two.querySelector('[data-testid="row-snippet"]').style.WebkitLineClamp).toBe('2');
    expect(anchors(two)[0].style.height).toBe(`${listRowHeight(true, 2, 'comfortable')}px`);
    // A row with no text of its own shows none: nothing made up.
    expect(two.querySelectorAll('[data-testid="row-snippet"]')).toHaveLength(1);
    expect(anchors(sampleOf('listDensity', 'compact'))[0].style.height).toBe(`${listRowHeight(true, 2, 'compact')}px`);
  });

  it('draws every other setting as the person has it, and leaves the setting itself alone', () => {
    useSettingsStore.setState({ listPreviewLines: 1, listDensity: 'compact', emailListStyle: 'default' });
    openTip(11);
    const sample = sampleOf('emailListStyle', 'compact');
    expect(rowsOf(sample)[0].classList.contains('row-dense')).toBe(true);
    expect(sample.querySelector('[data-testid="row-snippet"]').style.WebkitLineClamp).toBe('1');
    expect(S()).toMatchObject({ listPreviewLines: 1, listDensity: 'compact', emailListStyle: 'default' });
  });
});

// What an orchestrator's look at tips 3, 4, 5 and 11 found wrong.
describe('the window as it is drawn', () => {
  const px = (el) => Number.parseFloat(el?.style?.height);
  const MORE = [...OWN, mail(9, { subject: 'Fifth one', from: { name: 'Ivo Berg', address: 'ivo@example.com' } }),
    mail(10, { subject: 'Sixth one', from: { name: 'Uma Roy', address: 'uma@example.com' } })];

  it('lists the open account\'s Inbox, Sent and Archive found by name, however many folders come first', () => {
    useMailStore.setState({
      mailboxes: [{ path: 'INBOX', name: 'INBOX' }, ...['Clients', 'Receipts', 'Family', 'Travel', 'School', 'Projects', 'Old'].map((n) => ({ path: n, name: n })),
        { path: 'Sent', name: 'Sent' }, { path: 'ARCHIVE', name: 'ARCHIVE' }, { path: 'Spam', name: 'Spam' }],
    });
    openTip(3);
    const folders = [...sampleOf('layoutMode', 'three-column').querySelectorAll('[data-testid="mini-folder"]')].map((f) => f.textContent);
    expect(folders).toEqual([t('sidebar.inbox'), t('list.sent'), t('common.archiveFolder')]);
  });

  it('keeps no empty thread column ahead of the checkbox, except beside an expandable conversation', () => {
    useSettingsStore.setState({ threadMode: 'expandable' });
    useMailStore.setState({ sortedEmails: THREADED });
    for (const [n, setting, values] of [[3, 'layoutMode', ['three-column', 'two-column']], [5, 'theme', ['light', 'dark']],
      [11, 'emailListStyle', ['compact', 'default']], [4, 'threadMode', ['grouped', 'flat']]]) {
      openTip(n);
      for (const value of values) {
        expect(sampleOf(setting, value).querySelector('[data-testid="row-disclosure-slot"]'), `tip ${n} ${value}`).toBeNull();
      }
      cleanup();
    }
    openTip(4);
    expect(sampleOf('threadMode', 'expandable').querySelector('[data-testid="row-disclosure-slot"]')).not.toBeNull();
  });

  it('is tall enough for every row it lists and the open email, never cutting a row', () => {
    const { MINI_HEADER_PX } = MiniWorkspaceModule;
    expect(MINI_HEADER_PX, 'the list header has a fixed height').toBeGreaterThan(0);
    useMailStore.setState({ sortedEmails: MORE });
    // Tips 6-9 draw the same window under their own samples; tip 2 its folder chips over the rows.
    for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 11]) {
      for (const layoutMode of ['three-column', 'two-column']) {
        useSettingsStore.setState({ layoutMode });
        openTip(n);
        const samples = [...document.querySelectorAll('[data-testid="mini-workspace"]')];
        expect(samples.length, `tip ${n}`).toBeGreaterThan(0);
        for (const sample of samples) {
          const list = present(sample.querySelector('[data-testid="mini-list"]'), `tip ${n} list`);
          const header = list.querySelector('[data-testid="mini-list-header"]');
          expect(px(header), `tip ${n} header`).toBe(MINI_HEADER_PX);
          const rows = anchors(sample).reduce((sum, a) => sum + px(a), 0);
          const chips = list.querySelector('[data-testid="mini-folder-tabs"]');
          if (chips) expect(px(chips), `tip ${n} chips`).toBeGreaterThan(0);
          expect(px(list), `tip ${n} list ${sample.dataset.layout}`).toBe(MINI_HEADER_PX + (chips ? px(chips) : 0) + rows);
          expect(list.className, `tip ${n}`).not.toMatch(/max-h-/);
          const inner = px(sample) - 2;
          expect(inner, `tip ${n} window ${sample.dataset.layout}`).toBeGreaterThanOrEqual(px(list));
          const reader = sample.querySelector('[data-testid="mini-reader"]');
          if (sample.dataset.layout === 'below') expect(inner, `tip ${n} below`).toBe(px(list) + px(reader));
          if (sample.dataset.layout === 'beside') expect(px(reader), `tip ${n} beside`).toBe(inner);
        }
        cleanup();
      }
    }
  });

  it('tip 2: the window is tall enough for its whole sidebar, four accounts and six folders, every layout', () => {
    useMailStore.setState({
      accounts: ['Work Desk', 'Ann Lee', 'Home', 'Club'].map((name, i) => ({ id: `acct-${i}`, email: `a${i}@example.com`, name })),
      mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
        { path: 'Drafts', name: 'Drafts', specialUse: '\\Drafts' }, { path: 'Archive', name: 'Archive', specialUse: '\\Archive' },
        ...['Clients', 'Receipts', 'Family', 'Travel'].map((n) => ({ path: n, name: n }))],
    });
    for (const [accounts, layoutMode] of [['list', 'three-column'], ['list', 'two-column'], ['switcher', 'three-column']]) {
      useSettingsStore.setState({ sidebarAccounts: accounts, layoutMode });
      openTip(2);
      for (const value of ['tabs', 'shared', 'tree']) {
        const sample = sampleOf('sidebarFolders', value);
        const side = present(sample.querySelector('[data-testid="mini-sidebar"]'), `${value} sidebar`);
        // Its rows; the outline on the part that changes is drawn over them and takes no room.
        const kids = [...side.children].filter((el) => el.dataset.testid !== 'mini-focus');
        expect(kids.every((el) => px(el) > 0), `${accounts} ${layoutMode} ${value}: every sidebar row has its height`).toBe(true);
        const need = kids.reduce((sum, el) => sum + px(el), 0)
          + (kids.length - 1) * Number.parseFloat(side.style.rowGap) + 2 * Number.parseFloat(side.style.paddingTop);
        expect(need, `${accounts} ${layoutMode} ${value}`).toBeGreaterThan(0);
        expect(need, `${accounts} ${layoutMode} ${value}: sidebar fits`).toBeLessThanOrEqual(px(sample) - 2);
        // Still a whole window: the reader fills what the list leaves.
        const list = sample.querySelector('[data-testid="mini-list"]');
        const reader = sample.querySelector('[data-testid="mini-reader"]');
        if (sample.dataset.layout === 'below') expect(px(sample) - 2).toBe(px(list) + px(reader));
        else expect(px(reader)).toBe(px(sample) - 2);
      }
      cleanup();
    }
  });

  it('makes up a conversation from names and subjects none of the shown rows has', () => {
    useMailStore.setState({
      sortedEmails: [
        mail(21, { subject: t('tips.t1.sample.local'), from: { name: 'Lena Ortiz', address: 'lena@example.com' } }),
        mail(22, { subject: t('tips.t1.sample.onlyCopy'), from: { name: 'Sam Patel', address: 'sam@example.com' } }),
      ],
    });
    openTip(4);
    for (const mode of ['grouped', 'expandable', 'flat']) {
      const sample = sampleOf('threadMode', mode);
      const real = anchors(sample).filter((a) => a.dataset.example === 'false');
      expect(real.length, mode).toBe(2);
      const made = anchors(sample).filter((a) => a.dataset.example === 'true');
      expect(made.length, mode).toBeGreaterThan(0);
      for (const a of made) {
        for (const taken of ['Lena Ortiz', 'Sam Patel', t('tips.t1.sample.local'), 'quarterly numbers']) {
          expect(a.textContent, `${mode}: ${taken}`).not.toContain(taken);
        }
      }
      expect(sample.querySelector('[data-testid="mini-reader"]').textContent).not.toMatch(/Lena Ortiz|Sam Patel/);
    }
  });

  it('tip 11 is the list at its own width beside the open email, no sidebar, with the five newest messages', () => {
    useMailStore.setState({ sortedEmails: MORE });
    openTip(11);
    for (const [setting, value] of [['emailListStyle', 'default'], ['emailListStyle', 'compact'], ['listDensity', 'compact'], ['listPreviewLines', 2]]) {
      const sample = sampleOf(setting, value);
      expect(sample.dataset.layout, `${setting}=${value}`).toBe('beside');
      expect(sample.querySelector('[data-testid="mini-list"]').style.width, `${setting}=${value}`).toBe('62%');
      expect(sample.querySelector('[data-testid="mini-sidebar"]'), `${setting}=${value}`).toBeNull();
      expect(rowsOf(sample).map((r) => r.dataset.uid), `${setting}=${value}`).toEqual(['1', '2', '3', '4', '9']);
    }
    // Tips 3, 4 and 5 keep three rows.
    cleanup();
    openTip(3);
    expect(anchors(sampleOf('layoutMode', 'two-column'))).toHaveLength(3);
  });
});

describe('tip 5: the colours, on the sample only', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../../../styles/palettes.css'), 'utf8');
  const tokens = fs.readFileSync(path.resolve(__dirname, '../../../styles/tokens.css'), 'utf8');

  it('each theme in the current palette, each palette in the current theme, full width and two to a row', () => {
    useThemeStore.setState({ theme: 'light', palette: 'teal' });
    openTip(5);
    const toTab = (key) => fireEvent.click(screen.getByRole('tab', { name: t(key) }));
    // One colour set a row, its swatches beside its window; the app icons three to a row.
    const grid = (setting) => document.querySelector(`[data-testid="tip-group"][data-setting="${setting}"] [data-testid="tip-cards"]`);
    for (const theme of ['light', 'dark']) expect(sampleOf('theme', theme).dataset).toMatchObject({ theme, palette: 'teal' });
    expect(present(grid('theme'), 'theme cards').className).not.toMatch(/grid-cols-/);
    toTab('tips.t5.paletteIntro');
    for (const palette of TIPS[4].groups[1].options.map((o) => o.value)) {
      const root = sampleOf('palette', palette);
      expect(root.dataset).toMatchObject({ theme: 'light', palette });
      // The palette's variables are the ones its selector sets on that element.
      // Custom's are written from the person's own colours (utils/customPalette.js).
      const selector = palette === 'indigo' ? '[data-theme="light"] {' : `[data-theme="light"][data-palette="${palette}"]`;
      const sheet = palette === 'indigo' ? tokens : palette === 'custom' ? customPaletteCss(useThemeStore.getState().customPalette) : css;
      expect(sheet.includes(selector), palette).toBe(true);
    }
    expect(present(grid('palette'), 'palette cards').className).not.toMatch(/grid-cols-/);
    toTab('settings.icons.title');
    expect(present(grid('appIcon'), 'icon cards').className).toMatch(/grid-cols-3/);
  });

  it('never changes the app\'s own colours until an option is clicked', () => {
    useThemeStore.getState().setTheme('dark');
    useThemeStore.getState().setPalette('graphite');
    openTip(5);
    fireEvent.click(screen.getByRole('tab', { name: t('tips.t5.paletteIntro') }));
    sampleOf('palette', 'sage');
    expect(document.documentElement.dataset).toMatchObject({ theme: 'dark', palette: 'graphite' });
    expect(useThemeStore.getState()).toMatchObject({ theme: 'dark', palette: 'graphite' });
    fireEvent.click(option('palette', 'sage'));
    expect(document.documentElement.dataset.palette).toBe('sage');
  });
});
