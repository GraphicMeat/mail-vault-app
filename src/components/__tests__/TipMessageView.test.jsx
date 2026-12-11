// @vitest-environment jsdom
//
// The daily tips in the reader. Tip 1 explains where mail lives with the
// user's own mail: one real row per custody state, drawn by the list's row,
// and an Example row (never a claim about a real message) where the mailbox
// has none in that state. Tip 2 changes one setting with big live samples.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../i18n/index.js';

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));
vi.mock('../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../TagChips', () => ({ TagChips: () => null }));
vi.mock('../email/BimiLogo', () => ({ BimiLogo: () => null }));
vi.mock('../../services/bodyScan', () => ({
  getLinkAlertLevel: () => null,
  getAlertsForEmails: () => [],
  getCachedAlerts: () => [],
}));

const { useSettingsStore } = await import('../../stores/settingsStore');
const { useLifecycleStore } = await import('../../stores/lifecycleStore');
const { useMailStore } = await import('../../stores/mailStore');
const { LifecycleMessageView } = await import('../LifecycleMessageView');
const { LifecyclePinnedRows } = await import('../LifecyclePinnedRows');

const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const mail = (uid, extra = {}) => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@example.com>`,
  subject: `Subject ${uid}`, from: { name: `Sender ${uid}`, address: `s${uid}@example.com` },
  date: new Date(Date.UTC(2026, 11, 1, uid)).toISOString(), flags: ['\\Seen'],
  isArchived: false, source: 'server', ...extra,
});
const SERVER = mail(1);
const VAULT_UNPROVEN = mail(2, { isArchived: true, source: 'local' });
// As the list derives it: proven gone (this app deleted the server copy).
const ONLY_COPY = mail(3, { isArchived: true, source: 'local-only', serverDeleted: true });

function openTip(n, props = {}) {
  useLifecycleStore.setState({ rows: [tipRow(n)], openId: `tip:${n}` });
  return render(<LifecycleMessageView onOpenBilling={() => {}} onOpenSettings={props.onOpenSettings || vi.fn()} />);
}
const block = (state) => document.querySelector(`[data-testid="tip-state"][data-state="${state}"]`);
const rowIn = (state) => within(block(state)).getByTestId('tip-state-row');

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null });
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: [], localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' }, { path: 'Clients', name: 'Clients' }],
    selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(cleanup);

describe('tip 1: your mail, in two places', () => {
  it('reads as a tip from MailVault, with its art and its number', () => {
    openTip(1);
    expect(screen.getByRole('heading', { name: t('tips.t1.title') })).toBeTruthy();
    expect(screen.getByTestId('tip-counter').textContent).toBe(t('tips.counter', { n: 1, total: 12 }));
    expect(screen.getByTestId('tip-art').getAttribute('src')).toMatch(/tip-01-archive-vault/);
    expect(screen.getByTestId('tip-archive-vault').textContent).toContain(t('tips.t1.intro'));
  });

  it('shows one of the user\'s own messages in each state it has, drawn by the list row', () => {
    useMailStore.setState({ sortedEmails: [SERVER, VAULT_UNPROVEN, ONLY_COPY] });
    openTip(1);
    for (const [state, email] of [['server', SERVER], ['local', VAULT_UNPROVEN], ['only-copy', ONLY_COPY]]) {
      const row = rowIn(state);
      expect(row.dataset.example).toBe('false');
      expect(within(row).getByTestId('email-row').dataset.uid).toBe(String(email.uid));
    }
  });

  it('never shows gold for a message whose server copy is not proven gone', () => {
    useMailStore.setState({ sortedEmails: [SERVER, VAULT_UNPROVEN] });
    openTip(1);
    expect(within(rowIn('local')).getByTestId('email-row').dataset.uid).toBe(String(VAULT_UNPROVEN.uid));
    const gold = rowIn('only-copy');
    expect(gold.dataset.example).toBe('true');
    expect(within(gold).queryByTestId('email-row')).toBeNull();
  });

  it('builds a missing state\'s Example from the newest inbox message without its identity or claim', () => {
    useMailStore.setState({ sortedEmails: [SERVER, VAULT_UNPROVEN] });
    openTip(1);
    const example = rowIn('only-copy');
    expect(example.getAttribute('aria-label')).toBe(t('tips.t1.exampleLabel', { sender: 'Sender 2', subject: 'Subject 2' }));
    expect(example.textContent).toContain(t('tips.t1.example'));
    expect(example.hasAttribute('inert')).toBe(true);
    // Nothing that names the real message: no uid, no custody chip with a tooltip.
    expect(example.querySelector('[data-uid]')).toBeNull();
    expect(example.querySelector('[data-testid="msg-state-icon"]')).toBeNull();
    fireEvent.click(example);
    expect(useMailStore.getState().selectEmail).not.toHaveBeenCalled();
  });

  it('with no inbox mail at all shows three fictional examples', () => {
    openTip(1);
    for (const state of ['server', 'local', 'only-copy']) expect(rowIn(state).dataset.example).toBe('true');
    expect(rowIn('server').textContent).toContain('Northwind Bank');
    expect(rowIn('only-copy').textContent).toContain('Sam Patel');
  });

  it('a click on a real row opens that message', () => {
    useMailStore.setState({ sortedEmails: [SERVER] });
    openTip(1);
    fireEvent.click(within(rowIn('server')).getByTestId('email-row'));
    const call = useMailStore.getState().selectEmail.mock.calls[0];
    expect(call[4]).toMatchObject({ uid: SERVER.uid });
  });

  it('Show me my vault switches the list to the vault and closes the tip', () => {
    openTip(1);
    fireEvent.click(screen.getByTestId('tip-show-vault'));
    expect(useMailStore.getState().setViewMode).toHaveBeenCalledWith('local');
    expect(useLifecycleStore.getState().openId).toBeNull();
  });

  it('Got it closes the tip and keeps it read', () => {
    openTip(1);
    useLifecycleStore.getState().open('tip:1');
    fireEvent.click(screen.getByTestId('tip-got-it'));
    expect(useLifecycleStore.getState().openId).toBeNull();
    expect(useLifecycleStore.getState().rows[0].seen).toBe(true);
  });

  it('tells what comes tomorrow, offers the quiz and a way to stop', () => {
    openTip(1);
    expect(screen.getByTestId('tip-tomorrow').textContent).toBe(t('tips.tomorrow', { what: t('tips.t2.teaser') }));
    fireEvent.click(screen.getByTestId('tip-quiz'));
    expect(useLifecycleStore.getState().quizOpen).toBe(true);
  });

  it('Stop these tips turns them off and takes the tip away', () => {
    openTip(1);
    fireEvent.click(screen.getByTestId('tip-stop'));
    expect(useSettingsStore.getState().tipMessages).toBe(false);
    expect(useLifecycleStore.getState()).toMatchObject({ rows: [], openId: null });
  });
});

describe('tip 2: how your folders look', () => {
  const option = (value) => document.querySelector(`[data-testid="tip-option"][data-value="${value}"]`);

  it('offers Tabs, List and Tree as full samples of the user\'s own sidebar', () => {
    useMailStore.setState({ sortedEmails: [SERVER] });
    openTip(2);
    expect([...document.querySelectorAll('[data-testid="tip-option"]')].map(o => o.dataset.value)).toEqual(['tabs', 'shared', 'tree']);
    const sample = option('shared').querySelector('[data-sidebar-preview-folders]');
    expect(sample.dataset.sidebarPreviewFolders).toBe('shared');
    expect(sample.textContent).toContain('Ann Lee');
    expect(sample.textContent).toContain('Clients');
    expect(sample.textContent).toContain('Sender 1');
    expect(sample.textContent).not.toContain('Prime Cut Studio');
  });

  it('applies a click at once, marks the chosen one, and Reset puts the default back', () => {
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    openTip(2);
    expect(option('tabs').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(option('shared'));
    expect(useSettingsStore.getState().sidebarFolders).toBe('shared');
    expect(option('shared').getAttribute('aria-pressed')).toBe('true');
    expect(option('tabs').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByTestId('tip-reset'));
    expect(useSettingsStore.getState().sidebarFolders).toBe('tabs');
  });

  it('opens the sidebar settings for more', () => {
    const onOpenSettings = vi.fn();
    openTip(2, { onOpenSettings });
    fireEvent.click(screen.getByTestId('tip-more-settings'));
    expect(onOpenSettings).toHaveBeenCalledWith({ tab: 'appearance', section: 'sidebar' });
  });

  it('promises no tomorrow while tip 3 is not ready', () => {
    openTip(2);
    expect(screen.queryByTestId('tip-tomorrow')).toBeNull();
    expect(screen.getByTestId('tip-stop')).toBeTruthy();
  });
});

describe('the pinned row', () => {
  it('is titled with the tip, and a tip this app cannot show is not pinned', () => {
    useLifecycleStore.setState({ rows: [tipRow(1), tipRow(7)], openId: null });
    render(<LifecyclePinnedRows />);
    const rows = screen.getAllByTestId('lifecycle-pinned-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain(t('tips.t1.title'));
  });
});
