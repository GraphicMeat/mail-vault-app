// @vitest-environment jsdom
//
// The live samples of lessons 20, 22, 24 and 25 (the owner's round 7):
// - 20 keeps one of the person's emails in a bubble with the reader's own Keep button, the dock
//   drawn by the real KeepDockView inside the sample; the real kept list is never touched.
// - 22 draws the sidebar's real account rows and group rows over a copy of the person's groups,
//   edited with the real Groups page; Keep these groups writes them to the real settings.
// - 24 lists made-up scenario emails tagged Example, each opening in a sample reader with the
//   app's own warning signs, their dialogs and the real link-safety dialog, from fixture scan
//   results in the daemon's shape. Nothing is opened.
// - 25 draws the real network map over the person's own connection history (a read of the
//   daemon's log) and shows a connection's details on a click.
// A preview (readOnly) does none of it.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const daemonCalls = [];
vi.mock('../../../services/daemonClient', async (importOriginal) => ({
  ...(await importOriginal()),
  daemonCall: vi.fn(async (method, params) => {
    daemonCalls.push({ method, params });
    return globalThis.__daemon?.[method] ?? null;
  }),
}));
const shellOpen = vi.fn();
vi.mock('@tauri-apps/plugin-shell', () => ({ open: shellOpen }));
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useKeepStore } = await import('../../../stores/keepStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { usePrivacyStore } = await import('../../../stores/privacyStore');
const { TIPS } = await import('../../../data/tips.js');
const { TipMessageView, TipBody } = await import('../TipMessageView');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const tip = (n) => TIPS[n - 1];
const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const openTip = (n, props = {}) => render(<TipMessageView row={tipRow(n)} tip={tip(n)} onOpenSettings={props.onOpenSettings || vi.fn()} />);
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const sample = (id) => present(screen.queryByTestId(id), id);

const p = (name, address) => ({ name, address });
const mail = (uid, subject, from, date, extra = {}) => ({
  uid, subject, from, date, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@x.example>`,
  flags: ['\\Seen'], source: 'server', snippet: `${subject} text`, to: [p('Ann Lee', 'ann@example.com')], ...extra,
});
// Newest first, as the list holds them.
const MAIL = [
  mail(1, 'Cabin dates', p('Theo Grant', 'theo@mail.example'), '2026-03-10T10:00:00Z'),
  mail(2, 'Invoice 2291', p('Brightline Energy', 'billing@brightline.example'), '2026-03-08T10:00:00Z', { hasAttachments: true }),
  mail(3, 'Cabin photos', p('Theo Grant', 'theo@mail.example'), '2026-02-20T10:00:00Z'),
  mail(4, 'Re: Cabin dates', p('Mara Lind', 'mara@mail.example'), '2026-02-02T10:00:00Z'),
];
const ACCOUNTS = [
  { id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' },
  { id: 'acct-2', email: 'desk@work.example', name: 'Work Desk' },
];

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('open', vi.fn());
  shellOpen.mockClear();
  daemonCalls.length = 0;
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null });
  useKeepStore.setState({ items: [] });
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
  delete globalThis.__daemon;
  vi.unstubAllGlobals();
});

describe('lesson 20: keep an email in a bubble, in the sample', () => {
  const keep = () => sample('lesson-keep');
  const reader = () => present(keep().querySelector('[data-testid="lesson-keep-reader"]'), 'sample reader');
  const keepButton = () => present(reader().querySelector('[data-quick-action="keep"]'), 'the reader\'s Keep button');
  const bubbles = () => [...keep().querySelectorAll('[data-testid="keep-bubble"]')];
  const rows = () => [...keep().querySelectorAll('[data-testid="mini-row"]')];

  it('carries a sample of its own', () => {
    expect(tip(20).sample).toBe('keep');
  });

  it('keeps the open email in a bubble inside the sample, the real kept list untouched', () => {
    openTip(20);
    expect(reader().textContent).toContain('Cabin dates');
    fireEvent.click(keepButton());
    expect(bubbles()).toHaveLength(1);
    expect(within(keep()).getByTestId('keep-dock')).toBeTruthy();
    expect(bubbles()[0].textContent).toContain('Cabin dates');
    expect(useKeepStore.getState().items).toEqual([]);
  });

  it('a bubble opens its email again in the sample reader, and its X takes it away', () => {
    openTip(20);
    fireEvent.click(keepButton());
    fireEvent.click(rows()[1]);
    expect(reader().textContent).toContain('Invoice 2291');
    fireEvent.click(bubbles()[0]);
    expect(reader().textContent).toContain('Cabin dates');
    fireEvent.click(present(keep().querySelector('[data-testid="keep-bubble-close"]'), 'bubble X'));
    expect(bubbles()).toHaveLength(0);
  });

  it('an email from another sender makes a second bubble; one from the same sender joins its bubble', () => {
    openTip(20);
    fireEvent.click(keepButton());
    fireEvent.click(rows()[1]);
    fireEvent.click(keepButton());
    expect(bubbles()).toHaveLength(2);
    fireEvent.click(rows()[2]);
    fireEvent.click(keepButton());
    expect(bubbles()).toHaveLength(2);
    expect(keep().querySelector('[data-testid="keep-count"]')?.textContent).toBe('2');
  });

  it('explains it in short steps', () => {
    openTip(20);
    const text = keep().textContent;
    for (const key of ['tips.t20.stepKeep', 'tips.t20.stepBubble', 'tips.t20.stepOpen', 'tips.t20.stepMore']) expect(text).toContain(t(key));
  });

  it('a preview keeps nothing', () => {
    render(<TipBody tip={tip(20)} readOnly onDone={() => {}} />);
    fireEvent.click(keepButton());
    expect(bubbles()).toHaveLength(0);
  });
});

describe('lesson 22: account groups in a sample sidebar, kept for real on request', () => {
  const groups = () => sample('lesson-groups');
  const sidebar = () => present(groups().querySelector('[data-testid="lesson-groups-sidebar"]'), 'sample sidebar');
  const newGroup = (name) => {
    fireEvent.click(within(groups()).getByRole('button', { name: t('settings.groups.newGroup') }));
    const input = within(groups()).getByRole('textbox', { name: t('settings.groups.name') });
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };
  const edit = (name) => {
    const button = within(groups()).getByRole('button', { name: `${t('settings.groups.editGroup')}: ${name}` });
    if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button);
  };
  const moveTo = (account, group) => {
    const row = present([...groups().querySelectorAll('.groups-member')].find((b) => b.textContent.includes(account)), account);
    const select = row.querySelector('select');
    fireEvent.change(select, { target: { value: [...select.options].find((o) => o.textContent.includes(group)).value } });
  };

  it('draws the person\'s own accounts as the sidebar does', () => {
    openTip(22);
    expect(sidebar().textContent).toContain('Ann Lee');
    expect(sidebar().textContent).toContain('Work Desk');
  });

  it('starts from the person\'s own groups', () => {
    useSettingsStore.setState({ accountGroups: { 'acct-2': 'Work' }, accountGroupList: ['Work'] });
    openTip(22);
    const work = present(sidebar().querySelector('[role="group"][aria-label="Work"]'), 'Work group');
    expect(work.textContent).toContain('Work Desk');
  });

  // As in the sidebar, a group shows there once an account is in it.
  it('makes a group and puts an account in it, in the sample only', () => {
    openTip(22);
    newGroup('Family');
    expect(sidebar().querySelector('.sidebar-group-row')).toBeNull();
    moveTo('Ann Lee', 'Family');
    expect(present(sidebar().querySelector('.sidebar-group-row'), 'group row').textContent).toContain('Family');
    const family = present(sidebar().querySelector('[role="group"][aria-label="Family"]'), 'Family group');
    expect(family.textContent).toContain('Ann Lee');
    expect(S().accountGroupList).toEqual([]);
    expect(S().accountGroups).toEqual({});
  });

  it('the group-row style picked below changes the sample\'s group rows', () => {
    openTip(22);
    newGroup('Family');
    moveTo('Work Desk', 'Family');
    fireEvent.click(present(document.querySelector('[data-testid="tip-option"][data-setting="sidebarGroupStyle"][data-value="bubble"]'), 'bubble option'));
    expect(sidebar().querySelector('.sidebar-group-row').getAttribute('data-group-style')).toBe('bubble');
  });

  it('Keep these groups writes them, their accounts and colours to the real settings', () => {
    openTip(22);
    newGroup('Family');
    moveTo('Ann Lee', 'Family');
    edit('Family');
    fireEvent.click(within(groups()).getByRole('button', { name: `${t('settings.accounts.groupColor')}: #14b8a6` }));
    fireEvent.click(sample('lesson-groups-keep'));
    expect(S().accountGroupList).toContain('Family');
    expect(S().accountGroups).toEqual({ 'acct-1': 'Family' });
    expect(S().accountGroupColors).toEqual({ family: '#14b8a6' });
    expect(sample('lesson-groups-kept').textContent).toBe(t('tips.t22.kept'));
  });

  // Keep writes what the sample changed, nothing else: the person's groups made or loaded since
  // the lesson opened stay as they are.
  it('a group made elsewhere while the lesson is open survives Keep', () => {
    openTip(22);
    act(() => { S().createAccountGroup('Travel'); });
    newGroup('Family');
    moveTo('Ann Lee', 'Family');
    fireEvent.click(sample('lesson-groups-keep'));
    expect(S().accountGroupList).toEqual(expect.arrayContaining(['Travel', 'Family']));
  });

  it('an account that arrives after the lesson opened keeps its saved group', () => {
    openTip(22);
    act(() => {
      useMailStore.setState({ accounts: [...ACCOUNTS, { id: 'acct-3', email: 'late@home.example', name: 'Late Box' }] });
      useSettingsStore.setState({ accountGroups: { 'acct-3': 'Home' }, accountGroupList: ['Home'] });
    });
    newGroup('Family');
    moveTo('Ann Lee', 'Family');
    fireEvent.click(sample('lesson-groups-keep'));
    expect(S().accountGroups).toEqual({ 'acct-1': 'Family', 'acct-3': 'Home' });
  });

  it('deleting a group and giving its name to another keeps one group of that name, with the other\'s colour', () => {
    useSettingsStore.setState({ accountGroups: { 'acct-1': 'Home', 'acct-2': 'Work' }, accountGroupList: ['Home', 'Work'], accountGroupColors: { work: '#14b8a6' } });
    openTip(22);
    edit('Home');
    fireEvent.click(within(groups()).getByRole('button', { name: `${t('settings.groups.deleteGroup')} Home` }));
    edit('Work');
    const name = within(groups()).getByRole('textbox', { name: `${t('settings.groups.name')}: Work` });
    fireEvent.change(name, { target: { value: 'Home' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    fireEvent.click(sample('lesson-groups-keep'));
    expect(S().accountGroupList).toEqual(['Home']);
    expect(S().accountGroups).toEqual({ 'acct-2': 'Home' });
    expect(S().accountGroupColors).toEqual({ home: '#14b8a6' });
  });

  // Privacy mode hides a group's emoji wherever its name is masked, as the Groups page of Settings
  // does (`maskIcons`).
  it('hides the groups\' emojis in privacy mode, as Settings does', async () => {
    await usePrivacyStore.persist.rehydrate();
    useSettingsStore.setState({ accountGroups: { 'acct-1': 'Home' }, accountGroupList: ['Home'], accountGroupIcons: { home: '🏡' } });
    try {
      act(() => { usePrivacyStore.setState({ enabled: false, peek: false, captureMask: false }); });
      openTip(22);
      const icon = () => present(groups().querySelector('.groups-icon'), 'group icon button');
      expect(icon().textContent).toContain('🏡');
      act(() => { usePrivacyStore.setState({ enabled: true }); });
      expect(icon().textContent).not.toContain('🏡');
      expect(groups().textContent).not.toContain('🏡');
    } finally {
      act(() => { usePrivacyStore.setState({ enabled: false }); });
    }
  });

  // Keep writes renames that free and take each other's names: a chain (B to C, then A to B) and a
  // swap (A to Z, B to A, Z to B), each group keeping its own accounts, colour and icon.
  const renameTo = (from, to) => {
    edit(from);
    const name = within(groups()).getByRole('textbox', { name: `${t('settings.groups.name')}: ${from}` });
    fireEvent.change(name, { target: { value: to } });
    fireEvent.keyDown(name, { key: 'Enter' });
  };
  const twoGroups = () => useSettingsStore.setState({
    accountGroups: { 'acct-1': 'Alpha', 'acct-2': 'Beta' }, accountGroupList: ['Alpha', 'Beta'],
    accountGroupColors: { alpha: '#14b8a6', beta: '#f97316' }, accountGroupIcons: { alpha: '🏡', beta: '💼' },
  });

  it('keeps a chain of renames: Beta to Gamma, then Alpha to Beta', () => {
    twoGroups();
    openTip(22);
    renameTo('Beta', 'Gamma');
    renameTo('Alpha', 'Beta');
    fireEvent.click(sample('lesson-groups-keep'));
    expect([...S().accountGroupList].sort()).toEqual(['Beta', 'Gamma']);
    expect(S().accountGroups).toEqual({ 'acct-1': 'Beta', 'acct-2': 'Gamma' });
    expect(S().accountGroupColors).toEqual({ beta: '#14b8a6', gamma: '#f97316' });
    expect(S().accountGroupIcons).toEqual({ beta: '🏡', gamma: '💼' });
    expect(sample('lesson-groups-kept').textContent).toBe(t('tips.t22.kept'));
  });

  it('keeps a swap of two names', () => {
    twoGroups();
    openTip(22);
    renameTo('Alpha', 'Zeta');
    renameTo('Beta', 'Alpha');
    renameTo('Zeta', 'Beta');
    fireEvent.click(sample('lesson-groups-keep'));
    expect([...S().accountGroupList].sort()).toEqual(['Alpha', 'Beta']);
    expect(S().accountGroups).toEqual({ 'acct-1': 'Beta', 'acct-2': 'Alpha' });
    expect(S().accountGroupColors).toEqual({ beta: '#14b8a6', alpha: '#f97316' });
    expect(S().accountGroupIcons).toEqual({ beta: '🏡', alpha: '💼' });
  });

  // A group made elsewhere meanwhile took the new name: the renamed group keeps its old name and
  // its accounts, and Keep says so.
  it('a rename whose name was taken meanwhile keeps the old name and its accounts, and says so', () => {
    twoGroups();
    openTip(22);
    act(() => { S().createAccountGroup('Gamma'); });
    renameTo('Beta', 'Gamma');
    fireEvent.click(sample('lesson-groups-keep'));
    expect(S().accountGroups).toEqual({ 'acct-1': 'Alpha', 'acct-2': 'Beta' });
    expect([...S().accountGroupList].sort()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(S().accountGroupColors).toEqual({ alpha: '#14b8a6', beta: '#f97316' });
    expect(sample('lesson-groups-partly').textContent).toBe(t('tips.t22.keptPartly'));
    expect(screen.queryByTestId('lesson-groups-kept')).toBeNull();
  });

  it('Reset sample puts the person\'s own groups back in the sample', () => {
    openTip(22);
    newGroup('Family');
    moveTo('Ann Lee', 'Family');
    fireEvent.click(sample('lesson-groups-reset'));
    expect(sidebar().querySelector('.sidebar-group-row')).toBeNull();
  });

  it('a preview keeps nothing', () => {
    render(<TipBody tip={tip(22)} readOnly onDone={() => {}} />);
    fireEvent.click(sample('lesson-groups-keep'));
    expect(S().accountGroupList).toEqual([]);
    expect(groups().hasAttribute('inert')).toBe(true);
  });
});

describe('lesson 24: made-up emails with warning signs, opened in a sample reader', () => {
  const safety = () => sample('lesson-safety');
  const row = (scenario) => present(safety().querySelector(`[data-testid="mini-row"][data-scenario="${scenario}"]`), scenario);
  const reader = () => present(safety().querySelector('[data-testid="lesson-safety-reader"]'), 'sample reader');
  const named = (root, label) => [...root.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label);

  it('lists each scenario as an Example row, a clean one too', () => {
    openTip(24);
    const scenarios = [...safety().querySelectorAll('[data-testid="mini-row"]')].map((el) => el.getAttribute('data-scenario'));
    expect(scenarios).toEqual(['links', 'redirect', 'impersonation', 'senderName', 'replyTo', 'trackers', 'clean']);
    for (const el of safety().querySelectorAll('[data-testid="mini-row"]')) {
      expect(el.getAttribute('data-example')).toBe('true');
      expect(el.textContent).toContain(t('tips.t1.example'));
    }
    expect(named(row('links'), t('alert.link.dangerousLinksDetected')), 'the row\'s own link sign').toBeTruthy();
    // The lesson's tabs and options stay under the sample.
    expect(document.querySelector('[data-testid="tip-option"][data-setting="linkSafetyClickConfirm"]')).toBeTruthy();
  });

  it('opens a row in the reader with its signs, and the sign\'s dialog lists what the scan found', () => {
    openTip(24);
    fireEvent.click(row('links'));
    const sign = present(named(reader(), t('alert.link.dangerousLinksDetected')), 'reader link sign');
    fireEvent.click(sign);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain(t('linkSafety.reason.textMismatch', { textDomain: 'northbank.example', actualDomain: 'northbank-verify.example' }));
    expect(dialog.textContent).toContain(t('linkSafety.reason.dangerousScheme', { scheme: 'javascript' }));
    expect(dialog.textContent).toContain(t('linkSafety.reason.ipAddress', { ip: '203.0.113.7' }));
  });

  it('a flagged link asks first with the real dialog, and Open anyway opens nothing', () => {
    openTip(24);
    fireEvent.click(row('links'));
    const link = present(reader().querySelector('a[data-link-alert="red"]'), 'flagged link');
    fireEvent.click(link);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain(t('linkSafety.dangerousLinkDetected'));
    fireEvent.click(within(dialog).getByRole('button', { name: t('linkSafety.openAnyway') }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(shellOpen).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('with Open it picked, a flagged link asks nothing and the sample still opens nothing', () => {
    openTip(24);
    fireEvent.click(present(document.querySelector('[data-testid="tip-option"][data-setting="linkSafetyClickConfirm"][data-value="false"]'), 'Open it'));
    fireEvent.click(row('redirect'));
    fireEvent.click(present(reader().querySelector('a[data-link-alert="yellow"]'), 'suspicious link'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sample('lesson-safety-note').textContent).toBe(t('tips.t24.sampleOpened'));
    expect(shellOpen).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('shows the sender signs in the reader: impersonation, a suspicious name and Reply-To', () => {
    openTip(24);
    fireEvent.click(row('impersonation'));
    expect(named(reader(), t('alert.sender.senderImpersonationDetected'))).toBeTruthy();
    fireEvent.click(row('senderName'));
    expect(named(reader(), t('alert.sender.suspiciousSenderName'))).toBeTruthy();
    fireEvent.click(row('replyTo'));
    fireEvent.click(present(reader().querySelector('[data-testid="reply-to-alert-icon"]'), 'reply-to sign'));
    expect(screen.getByRole('alertdialog').textContent).toContain('quick-refund.example');
  });

  it('trackers read as blocked with Premium and blocking on, as loaded without Premium', () => {
    openTip(24);
    fireEvent.click(row('trackers'));
    expect(reader().querySelector('[data-testid="tracker-alert-icon"]').getAttribute('data-blocked')).toBe('true');
    expect(reader().querySelector('[data-mv-tracker-blocked]')).toBeTruthy();
    cleanup();
    useSettingsStore.setState({ billingProfile: null });
    openTip(24);
    fireEvent.click(row('trackers'));
    expect(reader().querySelector('[data-testid="tracker-alert-icon"]').getAttribute('data-blocked')).toBe('false');
    expect(reader().querySelector('[data-mv-tracker-blocked]')).toBeNull();
  });

  it('a clean email wears no sign', () => {
    openTip(24);
    fireEvent.click(row('clean'));
    expect(reader().querySelector('[data-testid="sender-alert-icon"], [data-testid="reply-to-alert-icon"], [data-testid="tracker-alert-icon"]')).toBeNull();
    expect(reader().querySelector('a[data-link-alert]')).toBeNull();
  });

  it('a preview is inert', () => {
    render(<TipBody tip={tip(24)} readOnly onDone={() => {}} />);
    expect(safety().hasAttribute('inert')).toBe(true);
  });
});

describe('lesson 25: the person\'s own network map, a connection\'s details on a click', () => {
  const now = Date.now();
  const event = (host, port, purpose, country, extra = {}) => ({
    atMs: now - 60000, direction: 'out', protocol: 'imap', host, ip: '192.0.2.10', port, purpose,
    account: 'ann@example.com', bytesUp: 1200, bytesDown: 48000, durationMs: 840, result: 'ok', country, ...extra,
  });
  const HISTORY = {
    'net.activity': { events: [
      event('imap.mail.example', 993, 'sync', 'DE'),
      event('smtp.mail.example', 465, 'send', 'DE', { protocol: 'smtp' }),
      event('updates.app.example', 443, 'update check', 'US', { protocol: 'https', account: '' }),
    ] },
    'net.geo': { countries: [
      { country: 'DE', connections: 2, bytesUp: 2400, bytesDown: 96000, hosts: ['imap.mail.example', 'smtp.mail.example'] },
      { country: 'US', connections: 1, bytesUp: 1200, bytesDown: 48000, hosts: ['updates.app.example'] },
    ] },
  };
  const net = () => sample('lesson-network');
  const hosts = () => [...net().querySelectorAll('[data-testid="lesson-net-host"]')].map((el) => el.getAttribute('data-host'));

  it('carries a sample of its own', () => {
    expect(tip(25).sample).toBe('network');
  });

  it('draws the real map over the person\'s own history, read from the daemon and nothing else', async () => {
    globalThis.__daemon = HISTORY;
    openTip(25);
    await waitFor(() => expect(net().querySelector('[data-testid="net-map-country"][data-country="DE"]')).toBeTruthy());
    const methods = daemonCalls.map((call) => call.method).filter((m) => m.startsWith('net.'));
    expect(new Set(methods)).toEqual(new Set(['net.activity', 'net.geo']));
  });

  it('a country shows its hosts, and a host its connection: time, host, port, purpose, bytes, result', async () => {
    globalThis.__daemon = HISTORY;
    openTip(25);
    const de = await waitFor(() => present(net().querySelector('[data-testid="net-map-country"][data-country="DE"]'), 'Germany'));
    fireEvent.click(de);
    expect(hosts()).toEqual(['imap.mail.example', 'smtp.mail.example']);
    fireEvent.click(present(net().querySelector('[data-testid="lesson-net-host"][data-host="imap.mail.example"]'), 'imap host'));
    const details = sample('lesson-net-details');
    expect(details.textContent).toContain('imap.mail.example');
    expect(details.querySelector('[data-testid="net-port"]').textContent).toBe('993');
    expect(details.textContent).toContain(t('netActivity.purposes.sync'));
    expect(details.textContent).toContain(t('netActivity.ok'));
  });

  it('filters by purpose', async () => {
    globalThis.__daemon = HISTORY;
    openTip(25);
    await waitFor(() => expect(hosts().length).toBe(3));
    fireEvent.change(sample('lesson-net-purpose'), { target: { value: 'send' } });
    expect(hosts()).toEqual(['smtp.mail.example']);
  });

  it('with no history yet the map is empty and says so', async () => {
    globalThis.__daemon = { 'net.activity': { events: [] }, 'net.geo': { countries: [] } };
    openTip(25);
    expect((await screen.findByTestId('lesson-net-empty')).textContent).toBe(t('tips.t25.noHistory'));
    expect(net().querySelector('[data-testid="net-map"]')).toBeTruthy();
  });

  it('a preview reads nothing', async () => {
    globalThis.__daemon = HISTORY;
    render(<TipBody tip={tip(25)} readOnly onDone={() => {}} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(daemonCalls.filter((call) => call.method.startsWith('net.'))).toEqual([]);
    expect(net().hasAttribute('inert')).toBe(true);
    expect(screen.queryByTestId('lesson-net-empty')).toBeNull();
  });
});
