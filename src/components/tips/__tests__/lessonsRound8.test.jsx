// @vitest-environment jsdom
//
// The owner's round 8:
// - 22: each group-row option card draws its look with the sidebar's own group row, over the
//   person's own groups and accounts (the sample's copy above it, or an example group when there
//   is none), the group rows outlined as what changes.
// - 24: the invitation to try the sample cannot be missed: a callout at its top, the first sign
//   called out until a sign, a link or a row is clicked, and a hint beside a flagged link.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));
vi.mock('../../../services/billingApi', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchPricing: vi.fn().mockRejectedValue(new Error('offline')),
  openInBrowser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../services/daemonClient', async (importOriginal) => ({
  ...(await importOriginal()),
  daemonCall: vi.fn(async () => null),
}));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }));
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { usePrivacyStore } = await import('../../../stores/privacyStore');
const { TIPS } = await import('../../../data/tips.js');
const { TipMessageView } = await import('../TipMessageView');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const tip = (n) => TIPS[n - 1];
const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const openTip = (n) => render(<TipMessageView row={tipRow(n)} tip={tip(n)} onOpenSettings={vi.fn()} />);
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const sample = (id) => present(screen.queryByTestId(id), id);

const p = (name, address) => ({ name, address });
const mail = (uid, subject, from, date) => ({
  uid, subject, from, date, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@x.example>`,
  flags: ['\\Seen'], source: 'server', snippet: `${subject} text`, to: [p('Ann Lee', 'ann@example.com')],
});
const MAIL = [
  mail(1, 'Cabin dates', p('Theo Grant', 'theo@mail.example'), '2026-03-10T10:00:00Z'),
  mail(2, 'Invoice 2291', p('Brightline Energy', 'billing@brightline.example'), '2026-03-08T10:00:00Z'),
];
const ACCOUNTS = [
  { id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' },
  { id: 'acct-2', email: 'desk@work.example', name: 'Work Desk' },
];

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('open', vi.fn());
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null });
  useMailStore.setState({
    accounts: ACCOUNTS, activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    emails: MAIL, sortedEmails: MAIL, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' }],
    selectEmail: vi.fn(async () => {}), setViewMode: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('lesson 22: each group-row option shows its look with the sidebar\'s own group row', () => {
  const STYLES = ['tinted', 'bubble', 'trailing'];
  const card = (value) => present(document.querySelector(`[data-testid="tip-option"][data-setting="sidebarGroupStyle"][data-value="${value}"]`), value)
    .closest('[data-testid="tip-card"]');
  const preview = (value) => present(card(value).querySelector('[data-testid="tip-preview"][data-kind="groupRows"]'), `${value} preview`);
  const groups = () => sample('lesson-groups');
  const member = (account) => present([...groups().querySelectorAll('.groups-member')].find((b) => b.textContent.includes(account)), account);

  it('draws every option in its own look, whichever is picked now', () => {
    useSettingsStore.setState({ accountGroups: { 'acct-2': 'Work' }, accountGroupList: ['Work'] });
    openTip(22);
    for (const value of STYLES) {
      const rows = [...preview(value).querySelectorAll('.sidebar-group-row')];
      expect(rows.length, value).toBeGreaterThan(0);
      for (const row of rows) expect(row.getAttribute('data-group-style'), value).toBe(value);
    }
    expect(S().sidebarGroupStyle).toBe('tinted');
  });

  it('draws the person\'s own group with its accounts', () => {
    useSettingsStore.setState({ accountGroups: { 'acct-2': 'Office' }, accountGroupList: ['Office'] });
    openTip(22);
    const shown = preview('bubble');
    const office = present(shown.querySelector('[role="group"][aria-label="Office"]'), 'Office group');
    expect(office.textContent).toContain('Work Desk');
  });

  it('with no group yet, an example group holds the person\'s accounts, and a group made in the sample replaces it', () => {
    openTip(22);
    const shown = () => preview('tinted');
    expect(shown().querySelector('.sidebar-group-row').textContent).toContain(t('workspace.groupRowsSample'));
    expect(shown().textContent).toContain('Ann Lee');
    fireEvent.click(within(groups()).getByRole('button', { name: t('settings.groups.newGroup') }));
    const input = within(groups()).getByRole('textbox', { name: t('settings.groups.name') });
    fireEvent.change(input, { target: { value: 'Family' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const select = member('Ann Lee').querySelector('select');
    fireEvent.change(select, { target: { value: [...select.options].find((o) => o.textContent.includes('Family')).value } });
    const family = present(shown().querySelector('[role="group"][aria-label="Family"]'), 'Family group');
    expect(family.textContent).toContain('Ann Lee');
    // Still only in the sample.
    expect(S().accountGroupList).toEqual([]);
  });

  it('outlines the group rows as what changes', () => {
    openTip(22);
    for (const value of STYLES) {
      expect(preview(value).querySelector('[data-testid="mini-focus"]'), value).toBeTruthy();
      expect(preview(value).textContent).toContain(t('tips.changesHere'));
    }
  });

  it('a click on a preview picks its option; nothing inside it can be reached', () => {
    openTip(22);
    const shown = preview('trailing');
    present(shown.querySelector('[inert]'), 'inert sample');
    fireEvent.click(shown);
    expect(S().sidebarGroupStyle).toBe('trailing');
  });

  it('hides the group\'s emoji in privacy mode', async () => {
    await usePrivacyStore.persist.rehydrate();
    useSettingsStore.setState({ accountGroups: { 'acct-1': 'Home' }, accountGroupList: ['Home'], accountGroupIcons: { home: '🏡' } });
    try {
      act(() => { usePrivacyStore.setState({ enabled: false, peek: false, captureMask: false }); });
      openTip(22);
      expect(preview('tinted').textContent).toContain('🏡');
      act(() => { usePrivacyStore.setState({ enabled: true }); });
      expect(preview('tinted').textContent).not.toContain('🏡');
    } finally {
      act(() => { usePrivacyStore.setState({ enabled: false }); });
    }
  });
});

describe('lesson 24: the sample invites a click and cannot be missed', () => {
  const safety = () => sample('lesson-safety');
  const row = (scenario) => present(safety().querySelector(`[data-testid="mini-row"][data-scenario="${scenario}"]`), scenario);
  const reader = () => present(safety().querySelector('[data-testid="lesson-safety-reader"]'), 'sample reader');
  const pulse = () => safety().querySelector('[data-testid="lesson-safety-pulse"]');
  const hints = () => [...reader().querySelectorAll('[data-testid="lesson-safety-link-hint"]')];

  it('opens with a callout above the emails: click a sign, a link or an email', () => {
    openTip(24);
    const callout = sample('lesson-safety-callout');
    expect(safety().contains(callout)).toBe(true);
    expect(callout.textContent).toContain(t('tips.t24.callout'));
    const firstRow = row('links');
    expect(callout.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('no longer hides the invitation at the end of the opening line', () => {
    openTip(24);
    expect(document.body.textContent).not.toContain('Click the sign for the details.');
    expect(document.body.textContent).toContain(t('tips.t24.whatSigns'));
  });

  it('calls out the first email\'s sign until a row is clicked', () => {
    openTip(24);
    const called = present(pulse(), 'pulse');
    expect(row('links').contains(called)).toBe(true);
    expect(called.querySelector(`button[aria-label="${t('alert.link.dangerousLinksDetected')}"]`)).toBeTruthy();
    fireEvent.click(row('redirect'));
    expect(pulse()).toBeNull();
  });

  it('a click on a sign ends the call-out too', () => {
    openTip(24);
    fireEvent.click(present(present(pulse(), 'pulse').querySelector('button'), 'called-out sign'));
    expect(pulse()).toBeNull();
  });

  it('a click on a link ends the call-out too', () => {
    openTip(24);
    present(pulse(), 'pulse');
    fireEvent.click(present(reader().querySelector('a[data-link-alert]'), 'flagged link'));
    expect(pulse()).toBeNull();
  });

  it('a flagged link carries a hint to try it, gone once a link was clicked', () => {
    openTip(24);
    expect(hints()).toHaveLength(1);
    expect(hints()[0].textContent).toContain(t('tips.t24.tryLink'));
    expect(hints()[0].previousElementSibling?.matches('a[data-link-alert]')).toBe(true);
    fireEvent.click(row('redirect'));
    expect(hints()).toHaveLength(1);
    fireEvent.click(row('clean'));
    expect(hints()).toHaveLength(0);
    fireEvent.click(row('redirect'));
    fireEvent.click(present(reader().querySelector('a[data-link-alert]'), 'flagged link'));
    const dialog = screen.queryByRole('alertdialog');
    if (dialog) fireEvent.click(within(dialog).getAllByRole('button', { name: t('common.cancel') })[0]);
    expect(hints()).toHaveLength(0);
  });
});
