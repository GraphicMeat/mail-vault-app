// @vitest-environment jsdom
//
// Tip 6 (the buttons of the mail app you know): each preset's sample is a
// small app window to play in, over the person's five newest messages. Every
// row carries that preset's row buttons, drawn by the list's own row and its
// own quick actions, and the open email that preset's reader buttons. A click
// acts on the sample alone: archive, delete, move and junk take the row away,
// star and read flip, snooze takes it away with a note, the rest say once that
// no mail is changed. Nothing reaches a real message, a store, the daemon or a
// server; Reset sample brings the five rows back. Unlike the other tip tests,
// the row's quick actions are the real ones here.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

// Every function of the api, counted and run as before.
vi.mock('../../../services/api', async (importOriginal) => {
  const real = await importOriginal();
  const counted = Object.fromEntries(Object.entries(real).map(([name, value]) => [name, typeof value === 'function' ? vi.fn(value) : value]));
  return {
    ...counted,
    lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
    lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
    lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
  };
});
vi.mock('../../../utils/composeOpener', async (importOriginal) => ({ ...(await importOriginal()), openCompose: vi.fn() }));
vi.mock('../../../services/workflows/readerWindow', async (importOriginal) => ({ ...(await importOriginal()), openEmailInWindow: vi.fn() }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const api = await import('../../../services/api');
const { openCompose } = await import('../../../utils/composeOpener');
const { openEmailInWindow } = await import('../../../services/workflows/readerWindow');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { activeQuickActionPreset } = await import('../../../utils/quickActionPresets');
const { TIPS } = await import('../../../data/tips.js');
const { TipMessageView } = await import('../TipMessageView');

const S = () => useSettingsStore.getState();
const tipRow = { id: 'tip:6', kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false };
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
  mail(4, { subject: 'Older one', from: { name: 'Olu Ade', address: 'olu@example.com' } }),
  mail(5, { subject: 'Fifth one', from: { name: 'Pia Novak', address: 'pia@example.com' } }),
  mail(6, { subject: 'Sixth one', from: { name: 'Theo Grant', address: 'theo@example.com' } }),
];
const SNAPSHOT = JSON.stringify(OWN);

// The store actions a real row or reader button would reach.
const STORE_ACTIONS = ['markSelectedAsRead', 'markSelectedAsUnread', 'setSelectedFlagged', 'moveEmails', 'purgeSelectedEverywhere',
  'setSelection', 'selectEmail', 'toggleFlagged', 'saveEmailsLocally', 'deleteEmailFromServer', 'archiveEmails', 'setViewMode'];
let spies;
const apiCalls = () => Object.values(api).filter((value) => vi.isMockFunction(value))
  .reduce((sum, fn) => sum + fn.mock.calls.length, 0);

const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const option = (value) => document.querySelector(`[data-testid="tip-option"][data-setting="quickActionPreset"][data-value="${value}"]`);
const sampleOf = (value) => present(
  present(option(value), value).closest('[data-testid="tip-card"]').querySelector('[data-testid="mini-workspace"]'),
  `${value} sample`,
);
const rowsOf = (sample) => [...sample.querySelectorAll('[data-testid="mini-row"]:not([data-leaving="true"]) [data-testid="email-row"]')];
const uids = (sample) => rowsOf(sample).map((row) => row.dataset.uid);
const openRow = (sample) => present(sample.querySelector('[data-testid="mini-row"][data-selected="true"]'), 'open row');
const rowButton = (sample, action) => present(openRow(sample).querySelector(`[data-quick-action="${action}"]`), `row ${action}`);
const readerButton = (sample, action) => present(sample.querySelector(`[data-testid="mini-reader"] [data-quick-action="${action}"]`), `reader ${action}`);
const note = (sample) => sample.closest('[data-testid="tip-preview"]').querySelector('[data-testid="sample-note"]');

function openTip() {
  return render(<TipMessageView row={tipRow} tip={TIPS[5]} onOpenSettings={vi.fn()} />);
}

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  spies = Object.fromEntries(STORE_ACTIONS.map((name) => [name, vi.fn()]));
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: OWN, emails: OWN, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent' }, { path: 'Archive', name: 'Archive' }, { path: 'Junk', name: 'Junk', specialUse: '\\Junk' }],
    selectedEmailIds: new Set(),
    ...spies,
  });
  spies.applyQuickActionPreset = vi.fn();
  useSettingsStore.setState({ applyQuickActionPreset: spies.applyQuickActionPreset });
  openCompose.mockClear();
  openEmailInWindow.mockClear();
});
afterEach(() => cleanup());

// Nothing real moved: no store action, no api call, no compose or window, the store's rows as they were.
function expectNothingReal(callsBefore) {
  for (const [name, spy] of Object.entries(spies)) expect(spy, name).not.toHaveBeenCalled();
  expect(apiCalls(), 'api calls').toBe(callsBefore);
  expect(openCompose).not.toHaveBeenCalled();
  expect(openEmailInWindow).not.toHaveBeenCalled();
  expect(JSON.stringify(useMailStore.getState().sortedEmails)).toBe(SNAPSHOT);
  expect(activeQuickActionPreset(S().quickActions)).toBe('mailvault');
}

describe('tip 6: a sample to play in', () => {
  it('each preset draws the five newest messages in a live window, the first open', () => {
    openTip();
    for (const preset of ['mailvault', 'gmail', 'outlook', 'thunderbird']) {
      const sample = sampleOf(preset);
      expect(sample.hasAttribute('inert'), preset).toBe(false);
      expect(sample.closest('[aria-hidden="true"]'), preset).toBeNull();
      expect(uids(sample), preset).toEqual(['1', '2', '3', '4', '5']);
      expect(openRow(sample).querySelector('[data-testid="email-row"]').dataset.uid).toBe('1');
      expect(sample.querySelector('[data-testid="mini-reader"] [data-testid="mini-subject"]').textContent).toBe('Lunch with Joanna Kim');
    }
  });

  it('the rows carry the preset\'s row buttons and the open email its reader buttons', () => {
    openTip();
    const inline = (sample) => [...openRow(sample).querySelectorAll('[data-quick-action]')].map((b) => b.dataset.quickAction);
    expect(inline(sampleOf('gmail'))).toEqual(['archive', 'delete', 'snooze', 'toggleRead']);
    expect(inline(sampleOf('outlook'))).toEqual(['delete', 'star']);
    expect(inline(sampleOf('thunderbird'))).toEqual(['archive', 'delete', 'star']);
    // MailVault's row opens its wheel from one button, as the list draws it.
    expect(openRow(sampleOf('mailvault')).querySelector('.quick-actions-trigger')).not.toBeNull();
    for (const preset of ['gmail', 'outlook', 'thunderbird']) {
      for (const action of ['reply', 'archive', 'delete']) readerButton(sampleOf(preset), action);
    }
    const mailvault = sampleOf('mailvault');
    readerButton(mailvault, 'reply');
    const trigger = mailvault.querySelector('[data-testid="mini-reader"] .reader-direct[aria-haspopup="dialog"]');
    fireEvent.click(present(trigger, 'email actions'));
    const sheet = present(document.querySelector('dialog[open].desk-sheet'), 'reader actions sheet');
    for (const action of ['archive', 'delete']) {
      expect(sheet.querySelector(`[data-quick-action="${action}"]`)).toBeTruthy();
    }
    fireEvent.keyDown(sheet, { key: 'Escape' });
  });

  it('archive, delete, move and junk take the row away from the sample only', async () => {
    openTip();
    const calls = apiCalls();
    const sample = sampleOf('gmail');
    fireEvent.click(rowButton(sample, 'archive'));
    await waitFor(() => expect(uids(sample)).toEqual(['2', '3', '4', '5']));
    expect(openRow(sample).querySelector('[data-testid="email-row"]').dataset.uid).toBe('2');
    fireEvent.click(rowButton(sample, 'delete'));
    await waitFor(() => expect(uids(sample)).toEqual(['3', '4', '5']));
    fireEvent.click(readerButton(sample, 'move'));
    await waitFor(() => expect(uids(sample)).toEqual(['4', '5']));
    fireEvent.click(readerButton(sample, 'spam'));
    await waitFor(() => expect(uids(sample)).toEqual(['5']));
    expectNothingReal(calls);
  });

  it('star and read flip on the sample\'s copy of the row', async () => {
    openTip();
    const calls = apiCalls();
    const thunderbird = sampleOf('thunderbird');
    fireEvent.click(rowButton(thunderbird, 'star'));
    await waitFor(() => expect(openRow(thunderbird).querySelector('[data-testid="star-toggle"]').getAttribute('aria-pressed')).toBe('true'));
    // Starred, the row offers Unstar instead, and it flips back.
    fireEvent.click(rowButton(thunderbird, 'unstar'));
    await waitFor(() => expect(openRow(thunderbird).querySelector('[data-testid="star-toggle"]').getAttribute('aria-pressed')).toBe('false'));
    const gmail = sampleOf('gmail');
    const subject = () => openRow(gmail).querySelector('[data-testid="row-subject"]');
    expect(subject().className).not.toMatch(/font-semibold/);
    fireEvent.click(rowButton(gmail, 'toggleRead'));
    await waitFor(() => expect(subject().className).toMatch(/font-semibold/));
    fireEvent.click(rowButton(gmail, 'toggleRead'));
    await waitFor(() => expect(subject().className).not.toMatch(/font-semibold/));
    expect(uids(gmail)).toEqual(['1', '2', '3', '4', '5']);
    expectNothingReal(calls);
  });

  it('snooze takes the row away with a note', async () => {
    openTip();
    const calls = apiCalls();
    const sample = sampleOf('gmail');
    fireEvent.click(rowButton(sample, 'snooze'));
    await waitFor(() => expect(uids(sample)).toEqual(['2', '3', '4', '5']));
    expect(note(sample).textContent).toContain(t('tips.t6.snoozed'));
    expectNothingReal(calls);
  });

  it('reply and the others change nothing and say so once', async () => {
    openTip();
    const calls = apiCalls();
    const sample = sampleOf('outlook');
    fireEvent.click(readerButton(sample, 'reply'));
    expect(note(sample).textContent).toContain(t('tips.t6.sampleNote'));
    fireEvent.click(readerButton(sample, 'forward'));
    expect(uids(sample)).toEqual(['1', '2', '3', '4', '5']);
    expectNothingReal(calls);
  });

  it('Reset sample brings the five rows back', async () => {
    openTip();
    const sample = sampleOf('gmail');
    fireEvent.click(rowButton(sample, 'archive'));
    fireEvent.click(rowButton(sample, 'toggleRead'));
    await waitFor(() => expect(uids(sample)).toEqual(['2', '3', '4', '5']));
    const reset = present(sample.closest('[data-testid="tip-preview"]').querySelector('[data-testid="sample-reset"]'), 'reset');
    expect(reset.textContent).toBe(t('tips.t6.resetSample'));
    fireEvent.click(reset);
    expect(uids(sample)).toEqual(['1', '2', '3', '4', '5']);
    expect(openRow(sample).querySelector('[data-testid="row-subject"]').className).not.toMatch(/font-semibold/);
  });

  it('keeps what was played while the list refreshes, and starts over only for new mail', async () => {
    openTip();
    const sample = sampleOf('gmail');
    fireEvent.click(rowButton(sample, 'archive'));
    await waitFor(() => expect(uids(sample)).toEqual(['2', '3', '4', '5']));
    // A sync tick: the same messages in new arrays, the folders read again.
    act(() => useMailStore.setState({ sortedEmails: [...OWN], mailboxes: [...useMailStore.getState().mailboxes] }));
    expect(uids(sample)).toEqual(['2', '3', '4', '5']);
    // New mail is a new list to play with.
    act(() => useMailStore.setState({ sortedEmails: [mail(7, { subject: 'Brand new', date: new Date(Date.UTC(2026, 11, 2)).toISOString() }), ...OWN] }));
    expect(uids(sample)).toEqual(['7', '1', '2', '3', '4']);
  });

  it('a click or double click on a row opens it in the sample, never in the app or a window', () => {
    openTip();
    const calls = apiCalls();
    const sample = sampleOf('gmail');
    const third = rowsOf(sample)[2];
    fireEvent.click(third);
    fireEvent.doubleClick(third);
    fireEvent.click(third.querySelector('input[type="checkbox"]'));
    expect(openRow(sample).querySelector('[data-testid="email-row"]').dataset.uid).toBe('3');
    expect(sample.querySelector('[data-testid="mini-reader"] [data-testid="mini-subject"]').textContent).toBe('Weekend plans');
    expectNothingReal(calls);
  });

  it('only the option\'s own button applies the preset', () => {
    openTip();
    fireEvent.click(rowButton(sampleOf('gmail'), 'snooze'));
    fireEvent.click(rowsOf(sampleOf('gmail'))[1]);
    expect(spies.applyQuickActionPreset).not.toHaveBeenCalled();
    fireEvent.click(option('gmail'));
    expect(spies.applyQuickActionPreset).toHaveBeenCalledWith('gmail');
  });
});
