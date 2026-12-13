// @vitest-environment jsdom
//
// The daily tips in the reader. Tip 1 explains where mail lives with the
// user's own mail: one real row per custody state, drawn by the list's row,
// and an Example row (never a claim about a real message) where the mailbox
// has none in that state. Tip 2 changes one setting with big live samples.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { setLocale, t } from '../../i18n/index.js';

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDeliverTip: vi.fn(),
}));
// Counts every custody reading, so a test can prove tip 1 stops reading the
// list once it has found its three states.
const custody = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../email/MessageStateIcon', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, describeMessageState: (...args) => { custody.calls += 1; return actual.describeMessageState(...args); } };
});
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
const { TIPS: ALL_TIPS } = await import('../../data/tips.js');
const { LifecyclePinnedRows } = await import('../LifecyclePinnedRows');
const { usePrivacyStore } = await import('../../stores/privacyStore');
const { setPrivacyDictionary } = await import('../../utils/privacy/privacyDictionary');
const { buildNameDictionary } = await import('../../utils/privacy/piiDetector');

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
const vaulted = (uid, extra) => mail(uid, { isArchived: true, source: 'local', ...extra });
const gold = (uid, extra) => mail(uid, { isArchived: true, source: 'local-only', serverDeleted: true, ...extra });
// 30 rows, newest first: server on even places, vault on odd, only copies at 3, 12 and 25.
const GOLD_AT = [3, 12, 25];
const mixed = ({ golds = true } = {}) => Array.from({ length: 30 }, (_, i) =>
  golds && GOLD_AT.includes(i) ? gold(200 + i) : i % 2 ? vaulted(200 + i) : mail(200 + i));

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
  useLifecycleStore.setState({ rows: [], openId: null, peek: null, quizOpen: false });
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
    expect(screen.getByTestId('tip-counter').textContent).toBe(t('tips.counter', { n: 1, total: ALL_TIPS.length }));
    expect(screen.getByTestId('tip-art').getAttribute('src')).toMatch(/tip-01-archive-vault/);
    expect(screen.getByTestId('tip-archive-vault').textContent).toContain(t('tips.t1.intro'));
  });

  it('shows one of the user\'s own messages in each state it has, drawn by the list row', () => {
    useMailStore.setState({ sortedEmails: [ONLY_COPY, VAULT_UNPROVEN, SERVER] });
    openTip(1);
    for (const [state, email] of [['server', SERVER], ['local', VAULT_UNPROVEN], ['only-copy', ONLY_COPY]]) {
      const row = rowIn(state);
      expect(row.dataset.example).toBe('false');
      expect(within(row).getByTestId('email-row').dataset.uid).toBe(String(email.uid));
    }
  });

  it('holds each list row in its own box: the row is absolute (the list\'s virtual row), its wrapper the anchor', () => {
    useMailStore.setState({ sortedEmails: [ONLY_COPY, VAULT_UNPROVEN, SERVER] });
    openTip(1);
    for (const state of ['server', 'local', 'only-copy']) {
      const wrapper = rowIn(state);
      const row = within(wrapper).getByTestId('email-row');
      expect(wrapper.style.position).toBe('relative');
      expect(wrapper.style.height).toBe(row.style.height);
      expect(row.style.height).not.toBe('');
    }
  });

  it('never shows gold for a message whose server copy is not proven gone', () => {
    useMailStore.setState({ sortedEmails: [VAULT_UNPROVEN, SERVER] });
    openTip(1);
    expect(within(rowIn('local')).getByTestId('email-row').dataset.uid).toBe(String(VAULT_UNPROVEN.uid));
    const gold = rowIn('only-copy');
    expect(gold.dataset.example).toBe('true');
    expect(within(gold).queryByTestId('email-row')).toBeNull();
  });

  it('builds a missing state\'s Example from the newest inbox message without its identity or claim', () => {
    useMailStore.setState({ sortedEmails: [VAULT_UNPROVEN, SERVER] });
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

  it('picks rows from what the list shows, never a vault row the list holds out', () => {
    // Snoozed, held by a view or deleted: still in localEmails, not in the list.
    useMailStore.setState({ sortedEmails: [SERVER], localEmails: [ONLY_COPY, VAULT_UNPROVEN] });
    openTip(1);
    expect(within(rowIn('server')).getByTestId('email-row').dataset.uid).toBe(String(SERVER.uid));
    expect(rowIn('local').dataset.example).toBe('true');
    expect(rowIn('only-copy').dataset.example).toBe('true');
  });

  it('takes the first row of each state in list order and stops reading once it has all three', () => {
    // The sample below the states fills from the same walk: its buckets fill near the top here.
    const rest = Array.from({ length: 50_000 }, (_, i) => mail(1000 + i));
    useMailStore.setState({ sortedEmails: [ONLY_COPY, VAULT_UNPROVEN, SERVER, ...mixed(), ...rest] });
    custody.calls = 0;
    openTip(1);
    // Three readings to find the states, plus the three list rows' own.
    expect(custody.calls).toBeLessThan(100);
    expect(within(rowIn('server')).getByTestId('email-row').dataset.uid).toBe(String(SERVER.uid));
  });

  it('masks the Example\'s spoken name and subject in privacy mode, as the list does', () => {
    const hydrated = vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true, peek: false, captureMask: false });
    setPrivacyDictionary(buildNameDictionary({ names: ['Joanna Kim', 'Nell Okafor'] }), { ready: true });
    try {
      const vault = mail(2, { isArchived: true, source: 'local', subject: 'Lunch with Nell Okafor', from: { name: 'Joanna Kim', address: 'jk@example.com' } });
      useMailStore.setState({ sortedEmails: [vault, SERVER] });
      openTip(1);
      const label = rowIn('only-copy').getAttribute('aria-label');
      expect(label).toBeTruthy();
      expect(label).not.toMatch(/Joanna|Kim/);
      expect(label).not.toMatch(/Nell|Okafor/);
    } finally {
      usePrivacyStore.setState({ enabled: false });
      setPrivacyDictionary(null, { ready: false });
      hydrated.mockRestore();
    }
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

  // "Stop these tips" asks first (LessonStopDialog): what the lessons are worth, where they stay,
  // and a third way, every lesson now.
  it('Stop these tips asks first; Keep one a day changes nothing', () => {
    openTip(1);
    fireEvent.click(screen.getByTestId('tip-stop'));
    const ask = screen.getByTestId('lessons-stop');
    expect(ask.textContent).toContain(t('tips.stopAsk.title'));
    expect(ask.textContent).toContain(t('tips.stopAsk.body'));
    expect(ask.textContent).toContain(t('tips.stopAsk.settings'));
    expect(useSettingsStore.getState().tipMessages).toBe(true);
    fireEvent.click(screen.getByTestId('lessons-stop-keep'));
    expect(screen.queryByTestId('lessons-stop')).toBeNull();
    expect(useSettingsStore.getState().tipMessages).toBe(true);
    expect(useLifecycleStore.getState().rows.map((r) => r.id)).toEqual(['tip:1']);
    expect(useLifecycleStore.getState().openId).toBe('tip:1');
  });

  it('Stop the lessons turns them off and takes the tip away', () => {
    openTip(1);
    fireEvent.click(screen.getByTestId('tip-stop'));
    fireEvent.click(screen.getByTestId('lessons-stop-confirm'));
    expect(screen.queryByTestId('lessons-stop')).toBeNull();
    expect(useSettingsStore.getState().tipMessages).toBe(false);
    expect(useLifecycleStore.getState()).toMatchObject({ rows: [], openId: null });
  });

  it('Send me all the lessons now delivers every lesson not in the thread yet, in order', async () => {
    const api = await import('../../services/api');
    const held = [tipRow(1)];
    api.lifecycleDeliverTip.mockReset();
    api.lifecycleDeliverTip.mockImplementation(async (n) => {
      held.unshift({ ...tipRow(n), atMs: Date.now() + n, picked: true });
      return { id: `tip:${n}`, rows: [...held] };
    });
    openTip(1);
    fireEvent.click(screen.getByTestId('tip-stop'));
    await act(async () => { fireEvent.click(screen.getByTestId('lessons-stop-all')); });
    await waitFor(() => expect(useLifecycleStore.getState().rows).toHaveLength(25));
    expect(api.lifecycleDeliverTip.mock.calls.map((c) => c[0])).toEqual(Array.from({ length: 24 }, (_, i) => i + 2));
    expect(screen.queryByTestId('lessons-stop')).toBeNull();
    expect(useSettingsStore.getState().tipMessages).toBe(true);
    expect(useLifecycleStore.getState().openId).toBe('tip:1');
  });
});

// The sample under tip 1: an Inbox with its own All mail / Server / Vault switch that
// changes only the sample. Ten rows per filter, the list's own rows where the mailbox
// has them, tagged Examples where it does not.
describe('tip 1: the All mail / Server / Vault sample', () => {
  const demo = () => screen.getByTestId('tip-demo');
  const demoRows = () => within(demo()).getAllByTestId('tip-demo-row');
  const pick = (label) => fireEvent.click(within(demo()).getByRole('button', { name: t(label) }));
  const uids = (rows) => rows.map((row) => Number(within(row).getByTestId('email-row').dataset.uid));
  // A real row's tone is the row's own claim (its custody chip); an Example's is its tag's chip.
  const toneOf = (row) => (row.dataset.example === 'false'
    ? row.querySelector('.custody-chip').dataset.tone
    : row.dataset.tone);
  const at = (...places) => places.map((i) => 200 + i);

  it('says what the switch does above a sample Inbox', () => {
    openTip(1);
    const tip = screen.getByTestId('tip-archive-vault');
    expect(screen.getByTestId('tip-demo-intro').textContent).toBe(t('tips.t1.demo.intro').replace(/<\/?\d>/g, ''));
    expect(tip.textContent).not.toContain('Above the list');
    expect(within(demo()).getByText(t('sidebar.inbox'))).toBeTruthy();
  });

  it('draws the switch like the list\'s own, All mail picked', () => {
    openTip(1);
    const sw = demo().querySelector('.mail-source-switch');
    expect(sw.getAttribute('role')).toBe('group');
    expect([...sw.querySelectorAll('button')].map((b) => [b.dataset.source, b.getAttribute('aria-pressed')]))
      .toEqual([['all', 'true'], ['server', 'false'], ['local', 'false']]);
    pick('sidebar.viewServer');
    expect(sw.querySelector('[data-source="server"]').getAttribute('aria-pressed')).toBe('true');
    expect(sw.querySelector('[data-source="all"]').getAttribute('aria-pressed')).toBe('false');
  });

  it('All mail shows the ten newest, three of them only copies, in list order', () => {
    useMailStore.setState({ sortedEmails: mixed() });
    openTip(1);
    const rows = demoRows();
    expect(rows).toHaveLength(10);
    expect(rows.every((row) => row.dataset.example === 'false')).toBe(true);
    expect(uids(rows)).toEqual(at(0, 1, 2, 3, 4, 5, 6, 7, 12, 25));
    expect(rows.filter((row) => toneOf(row) === 'only-copy')).toHaveLength(3);
    expect(screen.getByTestId('tip-demo-count').textContent).toBe(t('tips.t1.demo.count', { n: 10 }));
    expect(screen.getByTestId('tip-demo-note').textContent).toBe(t('tips.t1.demo.note.all'));
  });

  it('All mail and Vault keep every only copy among the ten newest, not just three', () => {
    useMailStore.setState({ sortedEmails: [gold(1), gold(2), gold(3), gold(4), gold(5), ...mixed({ golds: false })] });
    openTip(1);
    let rows = demoRows();
    expect(uids(rows)).toEqual([1, 2, 3, 4, 5, ...at(0, 1, 2, 3, 4)]);
    expect(rows.filter((row) => toneOf(row) === 'only-copy')).toHaveLength(5);
    pick('sidebar.viewVault');
    rows = demoRows();
    expect(uids(rows)).toEqual([1, 2, 3, 4, 5, ...at(1, 3, 5, 7, 9)]);
    expect(rows.filter((row) => toneOf(row) === 'only-copy')).toHaveLength(5);
  });

  it('Server shows only what is on the server', () => {
    useMailStore.setState({ sortedEmails: mixed() });
    openTip(1);
    pick('sidebar.viewServer');
    const rows = demoRows();
    expect(rows).toHaveLength(10);
    expect(rows.map(toneOf)).toEqual(Array(10).fill('server'));
    expect(uids(rows)).toEqual(at(0, 2, 4, 6, 8, 10, 14, 16, 18, 20));
    expect(screen.getByTestId('tip-demo-note').textContent).toBe(t('tips.t1.demo.note.server'));
  });

  it('Vault shows only what the vault holds, its three only copies among them', () => {
    useMailStore.setState({ sortedEmails: mixed() });
    openTip(1);
    pick('sidebar.viewVault');
    const rows = demoRows();
    expect(rows).toHaveLength(10);
    expect(rows.every((row) => ['local', 'only-copy'].includes(toneOf(row)))).toBe(true);
    expect(rows.filter((row) => toneOf(row) === 'only-copy')).toHaveLength(3);
    expect(uids(rows)).toEqual(at(1, 3, 5, 7, 9, 11, 12, 13, 15, 25));
    expect(screen.getByTestId('tip-demo-note').textContent).toBe(t('tips.t1.demo.note.local'));
  });

  it('switching changes only the sample, never the list\'s mail source', () => {
    const emails = mixed();
    useMailStore.setState({ sortedEmails: emails });
    openTip(1);
    pick('sidebar.viewServer');
    pick('sidebar.viewVault');
    pick('sidebar.allMail');
    expect(useMailStore.getState().setViewMode).not.toHaveBeenCalled();
    expect(useMailStore.getState().viewMode).toBe('all');
    expect(useMailStore.getState().sortedEmails).toBe(emails);
  });

  it('tops a short filter up with Examples: two server messages, eight Examples', () => {
    useMailStore.setState({ sortedEmails: [mail(1), mail(2)] });
    openTip(1);
    pick('sidebar.viewServer');
    const rows = demoRows();
    expect(rows).toHaveLength(10);
    expect(rows.map((row) => row.dataset.example)).toEqual(['false', 'false', ...Array(8).fill('true')]);
    expect(uids(rows.slice(0, 2))).toEqual([1, 2]);
    expect(rows.map(toneOf)).toEqual(Array(10).fill('server'));
  });

  it('with no proven only copy, All mail and Vault each show three Example only copies that claim nothing', () => {
    useMailStore.setState({ sortedEmails: mixed({ golds: false }) });
    openTip(1);
    for (const label of ['sidebar.allMail', 'sidebar.viewVault']) {
      pick(label);
      const rows = demoRows();
      expect(rows).toHaveLength(10);
      const golds = rows.filter((row) => toneOf(row) === 'only-copy');
      expect(golds).toHaveLength(3);
      for (const row of golds) {
        expect(row.dataset.example).toBe('true');
        expect(row.hasAttribute('inert')).toBe(true);
        expect(row.textContent).toContain(t('tips.t1.example'));
        expect(row.querySelector('[data-uid]')).toBeNull();
        expect(row.querySelector('[data-testid="msg-state-icon"]')).toBeNull();
      }
      expect(rows.filter((row) => row.dataset.example === 'false')).toHaveLength(7);
    }
  });

  it('with no mail at all, every filter is ten different made-up Examples', () => {
    openTip(1);
    for (const label of ['sidebar.allMail', 'sidebar.viewServer', 'sidebar.viewVault']) {
      pick(label);
      const rows = demoRows();
      expect(rows).toHaveLength(10);
      expect(rows.every((row) => row.dataset.example === 'true')).toBe(true);
      expect(new Set(rows.map((row) => row.getAttribute('aria-label'))).size).toBe(10);
    }
  });

  it('masks an Example\'s spoken name and subject in privacy mode', () => {
    const hydrated = vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true, peek: false, captureMask: false });
    setPrivacyDictionary(buildNameDictionary({ names: ['Joanna Kim', 'Nell Okafor'] }), { ready: true });
    try {
      useMailStore.setState({ sortedEmails: [mail(1, { subject: 'Lunch with Nell Okafor', from: { name: 'Joanna Kim', address: 'jk@example.com' } })] });
      openTip(1);
      pick('sidebar.viewVault');
      const labels = demoRows().map((row) => row.getAttribute('aria-label'));
      expect(labels.every(Boolean)).toBe(true);
      for (const label of labels) expect(label).not.toMatch(/Joanna|Kim|Nell|Okafor/);
    } finally {
      usePrivacyStore.setState({ enabled: false });
      setPrivacyDictionary(null, { ready: false });
      hydrated.mockRestore();
    }
  });

  it('draws real rows with the list\'s row, anchored in their box, and a click opens the message', () => {
    useMailStore.setState({ sortedEmails: mixed() });
    openTip(1);
    const wrapper = demoRows()[0];
    const row = within(wrapper).getByTestId('email-row');
    expect(wrapper.style.position).toBe('relative');
    expect(wrapper.style.height).toBe(row.style.height);
    fireEvent.click(row);
    expect(useMailStore.getState().selectEmail.mock.calls[0][4]).toMatchObject({ uid: 200 });
  });

  it('never repeats a message or a made-up row within one view', () => {
    // The made-up rows' own names and subjects, as a real mailbox could hold them.
    const who = (name, key) => ({ from: { name, address: `${name.split(' ')[0].toLowerCase()}@example.com` }, subject: t(key) });
    useMailStore.setState({ sortedEmails: [
      vaulted(1, who('Lena Ortiz', 'tips.t1.sample.local')),
      mail(2, who('Northwind Bank', 'tips.t1.sample.server')),
      mail(3, who('Sam Patel', 'tips.t1.sample.onlyCopy')),
    ] });
    openTip(1);
    for (const label of ['sidebar.allMail', 'sidebar.viewServer', 'sidebar.viewVault']) {
      pick(label);
      const rows = demoRows();
      expect(rows).toHaveLength(10);
      const examples = rows.filter((row) => row.dataset.example === 'true').map((row) => row.getAttribute('aria-label'));
      expect(new Set(examples).size).toBe(examples.length);
      const shown = rows.filter((row) => row.dataset.example === 'false')
        .flatMap((row) => [within(row).getByTestId('row-sender').textContent, within(row).getByTestId('row-subject').textContent]);
      for (const label of examples) for (const text of shown) expect(label).not.toContain(text);
    }
  });

  it('never borrows a shown message for an Example, nor one message twice', () => {
    useMailStore.setState({ sortedEmails: [mail(1), mail(2), vaulted(3), vaulted(4)] });
    openTip(1);
    pick('sidebar.viewServer');
    const examples = demoRows().filter((row) => row.dataset.example === 'true').map((row) => row.getAttribute('aria-label'));
    expect(examples).toHaveLength(8);
    expect(examples.filter((label) => /Sender [12]\b/.test(label))).toEqual([]);
    expect(examples.filter((label) => /Sender 3\b/.test(label))).toHaveLength(1);
    expect(examples.filter((label) => /Sender 4\b/.test(label))).toHaveLength(1);
  });

  for (const [style, density, lines] of [['compact', 'comfortable', 0], ['default', 'comfortable', 0], ['default', 'compact', 2], ['compact', 'compact', 1]]) {
    it(`draws an Example exactly as the list draws a row (${style}, ${density}, ${lines} preview lines)`, () => {
      useSettingsStore.setState({ emailListStyle: style, listDensity: density, listPreviewLines: lines });
      useMailStore.setState({ sortedEmails: [mail(1)] });
      openTip(1);
      pick('sidebar.viewServer');
      const [real, example] = demoRows();
      expect(example.dataset.example).toBe('true');
      expect(example.style.position).toBe('relative');
      expect(example.style.height).toBe(real.style.height);
      const realRow = within(real).getByTestId('email-row');
      const exampleRow = example.firstElementChild;
      // The same classes, but no pointer: an Example opens nothing.
      const cls = (el) => [...el.classList].filter((c) => c !== 'cursor-pointer').sort().join(' ');
      expect(cls(exampleRow)).toBe(cls(realRow));
      expect(exampleRow.classList.contains('cursor-pointer')).toBe(false);
      expect(exampleRow.style.height).toBe(realRow.style.height);
      for (const id of ['row-sender', 'row-subject', 'row-gutter']) {
        expect(cls(within(example).getByTestId(id))).toBe(cls(within(real).getByTestId(id)));
      }
      // The tag sits right after the sender; the chip in the gutter, as the real row's.
      expect(within(example).getByTestId('row-sender').nextElementSibling.textContent).toBe(t('tips.t1.example'));
      expect(within(example).getByTestId('row-state-slot').querySelector('.custody-chip').dataset.tone).toBe('server');
      expect(example.querySelector('[data-testid="msg-state-icon"]')).toBeNull();
      expect(example.querySelector('[data-uid]')).toBeNull();
    });
  }

  it('reads the list once, at most 2000 rows, however long it is', () => {
    useMailStore.setState({ sortedEmails: Array.from({ length: 50_000 }, (_, i) => mail(1000 + i)) });
    custody.calls = 0;
    openTip(1);
    // The walk's 2000 readings at most, plus the rows on screen reading their own.
    expect(custody.calls).toBeLessThan(2100);
    custody.calls = 0;
    pick('sidebar.viewServer');
    pick('sidebar.viewVault');
    expect(custody.calls).toBeLessThan(100);
  });
});

// Tip 2 draws each option as tip 4 draws its own: the app window with the person's newest mail as
// real rows and the first open, its sidebar (or the strip above the list) laid out as the option.
describe('tip 2: how your folders look', () => {
  const option = (value) => document.querySelector(`[data-testid="tip-option"][data-value="${value}"]`);
  const sample = (value) => {
    const card = option(value)?.closest('[data-testid="tip-card"]');
    const found = card?.querySelector('[data-testid="tip-preview"] [data-testid="mini-workspace"]');
    expect(found, `app window of ${value}`).toBeTruthy();
    return found;
  };
  const sidebar = (value) => sample(value).querySelector('[data-testid="mini-sidebar"]');
  const names = (els) => els.map((el) => el.textContent.trim());
  const twoAccounts = () => useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }, { id: 'acct-2', email: 'bo@example.com', name: 'Bo Chen' }],
  });

  it('offers Tabs, List and Tree, each an app window of the user\'s own mail, not the old small sidebar', () => {
    useMailStore.setState({ sortedEmails: [SERVER] });
    openTip(2);
    expect([...document.querySelectorAll('[data-testid="tip-option"]')].map(o => o.dataset.value)).toEqual(['tabs', 'shared', 'tree']);
    expect(document.querySelector('[data-sidebar-preview-folders]')).toBeNull();
    for (const value of ['tabs', 'shared', 'tree']) {
      const win = sample(value);
      expect(sidebar(value).dataset.folders, value).toBe(value);
      expect(win.textContent, value).toContain('Ann Lee');
      expect(win.querySelector('[data-testid="email-row"]').dataset.uid, value).toBe(String(SERVER.uid));
      expect(win.querySelector('[data-testid="mini-reader"]'), value).not.toBeNull();
      expect(win.textContent, value).not.toContain('Prime Cut Studio');
      // Real rows hold buttons of their own: the window sits outside the option's button.
      expect(win.closest('button'), value).toBeNull();
    }
  });

  it('Tabs: the folders as the list\'s chip row above the rows, Inbox on, none in the sidebar', () => {
    openTip(2);
    const win = sample('tabs');
    const strip = win.querySelector('[data-testid="mini-list"] [data-testid="mini-folder-tabs"]');
    expect(strip, 'chip row in the list').toBeTruthy();
    expect(strip.classList.contains('folder-tabs')).toBe(true);
    const chips = [...strip.querySelectorAll('.folder-tab')];
    // As many chips as fit, Inbox first; the rest behind "More folders".
    expect(names(chips)).toEqual([t('sidebar.inbox'), t('list.sent')]);
    expect(strip.querySelector('[data-testid="mini-folder-more"]').textContent).toBe(t('sidebar.moreFolders', { count: 1 }));
    expect(chips.find((c) => c.textContent.includes(t('sidebar.inbox'))).getAttribute('aria-current')).toBe('true');
    // Under the list's header, above its first row.
    const header = win.querySelector('[data-testid="mini-list-header"]');
    const firstRow = win.querySelector('[data-testid="mini-row"]');
    expect(header.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    if (firstRow) expect(strip.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sidebar('tabs').querySelectorAll('[data-testid="mini-folder"]')).toHaveLength(0);
    for (const value of ['shared', 'tree']) expect(sample(value).querySelector('[data-testid="mini-folder-tabs"]'), value).toBeNull();
  });

  // The sample cannot be scrolled: a chip that does not fit whole wraps out of sight (laid out below
  // the row's line) and is counted under "More folders", never left cut off at the edge.
  it('Tabs: a chip that does not fit goes under "More folders"', () => {
    const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
      configurable: true,
      get() { return this.classList?.contains('folder-tab') && this.textContent.includes(t('list.sent')) ? 34 : 0; },
    });
    try {
      openTip(2);
      const strip = sample('tabs').querySelector('[data-testid="mini-folder-tabs"]');
      const sent = [...strip.querySelectorAll('.folder-tab')].find((chip) => chip.textContent.includes(t('list.sent')));
      expect(sent.getAttribute('aria-hidden')).toBe('true');
      expect(strip.querySelector('[data-testid="mini-folder-more"]').textContent).toBe(t('sidebar.moreFolders', { count: 2 }));
    } finally {
      if (offsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', offsetTop);
      else delete HTMLElement.prototype.offsetTop;
    }
  });

  it('List: every account, then the open account\'s folders under them', () => {
    twoAccounts();
    openTip(2);
    const side = sidebar('shared');
    const items = [...side.querySelectorAll('[data-testid="mini-account"], [data-testid="mini-folder"]')];
    expect(items.map((el) => el.dataset.testid)).toEqual(['mini-account', 'mini-account', 'mini-folder', 'mini-folder', 'mini-folder']);
    expect(names(items.filter((el) => el.dataset.testid === 'mini-folder'))).toEqual([t('sidebar.inbox'), t('list.sent'), 'Clients']);
    for (const folder of side.querySelectorAll('[data-testid="mini-folder"]')) expect(folder.dataset.indent).not.toBe('true');
  });

  it('Tree: each account with its folders indented under it, the others folded', () => {
    twoAccounts();
    openTip(2);
    const side = sidebar('tree');
    const items = [...side.querySelectorAll('[data-testid="mini-account"], [data-testid="mini-folder"]')];
    expect(items.map((el) => el.dataset.testid)).toEqual(['mini-account', 'mini-folder', 'mini-folder', 'mini-folder', 'mini-account']);
    expect(items[0].textContent).toContain('Ann Lee');
    expect(items[0].dataset.open).toBe('true');
    expect(items[4].dataset.open).toBe('false');
    for (const folder of side.querySelectorAll('[data-testid="mini-folder"]')) expect(folder.dataset.indent).toBe('true');
  });

  it('draws the list\'s first three messages in the list\'s order, without sorting them again', () => {
    useMailStore.setState({ sortedEmails: [mail(1), mail(5), mail(3), mail(9)] });
    openTip(2);
    for (const value of ['tabs', 'shared', 'tree']) {
      const uids = [...sample(value).querySelectorAll('[data-testid="mini-row"] [data-testid="email-row"]')].map((row) => row.dataset.uid);
      expect(uids, value).toEqual(['1', '5', '3']);
    }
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

  it('a click on a sample picks its option and opens no message', () => {
    useMailStore.setState({ sortedEmails: [SERVER] });
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    openTip(2);
    fireEvent.click(sample('tree').closest('[data-testid="tip-preview"]'));
    expect(useSettingsStore.getState().sidebarFolders).toBe('tree');
    expect(useMailStore.getState().selectEmail).not.toHaveBeenCalled();
  });

  it('offers Tree switched off while the account switcher is on, as Settings does', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'tabs' });
    openTip(2);
    const tree = option('tree');
    expect(tree.disabled).toBe(true);
    expect(tree.textContent).toContain(t('workspace.sidebarFoldersNeedsList'));
    expect(tree.textContent).not.toContain(t('tips.t2.treeHint'));
    // Drawn as it would look: with the account list it needs.
    expect(sidebar('tree').dataset).toMatchObject({ folders: 'tree', accounts: 'list' });
    // The others as the person has them: one account picked from the switcher.
    expect(sidebar('shared').dataset).toMatchObject({ folders: 'shared', accounts: 'switcher' });
    expect(sidebar('shared').querySelector('[data-testid="mini-switcher"]')).not.toBeNull();
    expect(option('shared').disabled).toBe(false);
    fireEvent.click(tree);
    fireEvent.click(sample('tree').closest('[data-testid="tip-preview"]'));
    expect(useSettingsStore.getState().sidebarFolders).toBe('tabs');
  });

  // The sidebar section is Advanced only: in Regular, Settings opens in Advanced for that visit.
  it('opens the sidebar settings for more, in Advanced for this visit only', () => {
    const onOpenSettings = vi.fn();
    openTip(2, { onOpenSettings });
    fireEvent.click(screen.getByTestId('tip-more-settings'));
    expect(onOpenSettings).toHaveBeenCalledWith({ tab: 'appearance', section: 'sidebar', labelKey: 'workspace.sidebarFolders', sessionAdvanced: true });
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
  });

  it('opens the sidebar settings as they are for someone already in Advanced', () => {
    useSettingsStore.setState({ settingsAdvanced: true });
    const onOpenSettings = vi.fn();
    openTip(2, { onOpenSettings });
    fireEvent.click(screen.getByTestId('tip-more-settings'));
    expect(onOpenSettings).toHaveBeenCalledWith({ tab: 'appearance', section: 'sidebar', labelKey: 'workspace.sidebarFolders' });
  });

  it('names tomorrow\'s tip 3 though it is not ready yet, as a link to its preview', () => {
    openTip(2);
    expect(screen.getByTestId('tip-tomorrow').textContent).toBe(t('tips.tomorrow', { what: t('tips.t3.teaser') }));
    expect(screen.getByTestId('tip-stop')).toBeTruthy();
  });
});

describe('the pinned row', () => {
  // A tip sits in the list among the mail (LifecycleListRows); it is pinned only where the list has
  // no time order to place it in.
  it('is the lessons\' thread, "MailVault onboarding", and a tip this app cannot show is not in it', () => {
    useLifecycleStore.setState({ rows: [tipRow(1), tipRow(26)], openId: null });
    render(<LifecyclePinnedRows tips />);
    const rows = screen.getAllByTestId('lifecycle-pinned-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain(t('tips.thread.subject'));
    expect(screen.queryByTestId('lifecycle-thread-count')).toBeNull();
  });
});

// Lessons 13-25 joined the registry: the footer and the counter count 25.
describe('the footer counts 25 lessons', () => {
  // Premium: lesson 12's plans (PremiumOffer) would fetch prices for a free user.
  beforeEach(() => useSettingsStore.setState({ billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active' } }));
  const view = async (n) => {
    const { TipMessageView } = await import('../tips/TipMessageView');
    const { TIPS } = await import('../../data/tips.js');
    return render(<TipMessageView row={tipRow(n)} tip={TIPS[n - 1]} onOpenSettings={vi.fn()} />);
  };

  it('lesson 12 names lesson 13 tomorrow, and the counter reads of 25', async () => {
    await view(12);
    expect(screen.getByTestId('tip-tomorrow').textContent).toBe('Tomorrow: get back mail you deleted.');
    expect(screen.getByTestId('tip-counter').textContent).toBe('Tip 12 of 25');
    expect(screen.queryByTestId('tip-last')).toBeNull();
  });

  it('lesson 25 says it is the last one', async () => {
    await view(25);
    expect(screen.getByTestId('tip-counter').textContent).toBe('Tip 25 of 25');
    expect(screen.getByTestId('tip-last').textContent).toBe(t('tips.lastTip'));
    expect(screen.queryByTestId('tip-tomorrow')).toBeNull();
  });
});
