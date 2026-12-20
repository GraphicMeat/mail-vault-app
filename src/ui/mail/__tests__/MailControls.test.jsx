// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SearchBar } from '../../../components/SearchBar';
import { EmailList } from '../../../components/EmailList';
import { useSearchStore } from '../../../stores/searchStore';
import { useTagStore } from '../../../stores/tagStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { selectionKey } from '../../../stores/slices/unifiedHelpers';
import { useMailStore } from '../../../stores/mailStore';
import { MailGrid } from '../../workspace/MailGrid';
import { DateSelection } from '../DateSelection';
import { viewDefFromRequest } from '../../../utils/viewDefFromSearch';
import { useShownMail, useDeleteShortcut } from '../VisibleMail';
import { visibleMail } from '../../../utils/visibleMail';

// Vite aliases the primitives in packaged builds. Exercise the same search
// component here, replacing only the call that would contact a mail service.
vi.mock('../../../components/ui/primitives.js', async (original) => ({
  ...(await original()),
  SearchControls: (await import('../../workspace/Search')).SearchControls,
  ReviewMailList: (props) => <MailGrid {...props} />,
}));

const settings = useSettingsStore.getState();
const search = useSearchStore.getState();
const mail = useMailStore.getState();
const tags = useTagStore.getState();
const run = vi.fn();

beforeEach(() => {
  vi.stubGlobal('CSS', { escape: String });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (callback) => setTimeout(callback, 1));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  useSearchStore.setState({ performSearch: run });
  useMailStore.setState({ activeAccountId: 'account', activeMailbox: 'INBOX', unifiedInbox: false });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useSearchStore.setState(search);
  useSettingsStore.setState(settings);
  useTagStore.setState(tags);
  useMailStore.setState(mail);
  run.mockClear();
});

it('restores a full recent query and commits chosen tags only when Done is pressed', async () => {
  useSettingsStore.setState({ searchHistory: ['from:ann has:attachment', 'travel'] });
  useTagStore.setState({ tags: [{ id: 'travel', name: 'Travel' }] });
  render(<SearchBar />);
  expect(screen.queryByTestId('search-recent')).toBeNull();
  fireEvent.click(screen.getByTestId('search-history-button'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ann' } });
  fireEvent.click(screen.getByTestId('search-recent'));
  expect(screen.getByTestId('mail-search-input').value).toBe('from:ann has:attachment');
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByTestId('search-tags-button'));
  const sheet = within(screen.getByRole('dialog'));
  fireEvent.click(sheet.getByRole('button', { name: 'Travel' }));
  expect(useSearchStore.getState().searchQuery).toBe('from:ann has:attachment');
  fireEvent.click(sheet.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(useSearchStore.getState().searchQuery).toBe('from:ann has:attachment tag:Travel');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps filters in a draft on dismiss, and applies the date preset and starred option together', async () => {
  render(<SearchBar />);
  const open = () => fireEvent.click(screen.getByTestId('search-filters-toggle'));
  open();
  fireEvent.click(screen.getByRole('checkbox', { name: /Starred/i }));
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(useSearchStore.getState().searchFilters.starred).toBeFalsy();
  open();
  const sheet = within(screen.getByRole('dialog'));
  fireEvent.click(sheet.getByRole('checkbox', { name: /Starred/i }));
  fireEvent.click(sheet.getByRole('button', { name: /week/i }));
  fireEvent.click(sheet.getByRole('button', { name: 'Search' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const { starred, dateFrom, dateTo } = useSearchStore.getState().searchFilters;
  expect(starred).toBe(true);
  expect(Date.parse(dateTo) - Date.parse(dateFrom)).toBe(6 * 86400000);
});

const messages = [
  { uid: 1, subject: 'First', date: '2025-02-01T10:00:00', flags: [] },
  { uid: 2, messageId: '<message-two@test>', subject: 'Second', date: '2025-02-02T10:00:00', flags: [] },
  { uid: 3, subject: 'Older', date: '2024-12-01T10:00:00', flags: [] },
];
const keyOf = (m) => m.uid;

it('applies a list filter before selecting by date and excludes filtered siblings', () => {
  const rows = messages.map((message, index) => ({
    ...message,
    has_attachments: index === 1,
    from: { name: 'Sender', address: 'sender@example.test' },
  }));
  useSettingsStore.setState({
    emailListView: 'list',
    emailListGrouping: 'chronological',
    threadMode: 'flat',
  });
  useMailStore.setState({
    accounts: [{ id: 'account', email: 'account@example.test' }],
    sortedEmails: rows,
    emails: rows,
    totalEmails: rows.length,
    loading: false,
  });
  render(<EmailList />);
  fireEvent.click(screen.getByRole('button', { name: 'Filters and view' }));
  fireEvent.click(screen.getByRole('switch', { name: 'With attachments' }));
  expect(visibleMail()).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 email' }));
  expect(visibleMail().map(keyOf)).toEqual([2]);
  fireEvent.click(screen.getByRole('button', { name: 'Select messages' }));
  fireEvent.click(screen.getByRole('button', { name: 'By date' }));
  fireEvent.click(screen.getByText('2025'));
  fireEvent.click(screen.getByRole('button', { name: 'Select 1 email' }));
  expect([...useMailStore.getState().selectedEmailIds]).toEqual(['account:INBOX:2']);
});

it('shows loaded scope and selects only the matching year with real message snapshots', () => {
  const close = vi.fn(),
    load = vi.fn();
  render(
    <DateSelection
      rows={messages}
      selected={new Set()}
      selKey={(m) => selectionKey(m, useMailStore.getState())}
      loaded={3}
      total={12}
      scope="Inbox"
      onLoadMore={load}
      onClose={close}
    />,
  );
  expect(screen.getByText('3 of 12 loaded')).toBeTruthy();
  fireEvent.click(screen.getByText('Load more emails'));
  expect(load).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('2025'));
  fireEvent.click(screen.getByRole('button', { name: 'Select 2 emails' }));
  const state = useMailStore.getState();
  expect([...state.selectedEmailIds]).toEqual(['account:INBOX:1', 'account:INBOX:2']);
  expect(state.selectedEmailSnapshots.get('account:INBOX:2').messageId).toBe('<message-two@test>');
  expect(close).toHaveBeenCalledOnce();
});

it('filters thread checkboxes to listed messages but reports the full conversation size', () => {
  const select = vi.fn();
  const eligible = new Map(messages.slice(0, 2).map((m) => [m.uid, m]));
  const thread = { threadId: 'abc', messageCount: 3, emails: messages, lastEmail: messages[2] };
  render(
    <MailGrid
      label="Inbox"
      rows={[{ type: 'thread', thread }]}
      rowKey={() => 'abc'}
      selKey={keyOf}
      eligible={eligible}
      selected={new Set([1])}
      editing
      monthHeaders={new Set()}
      select={select}
    />,
  );
  const row = screen.getByRole('row');
  expect(row.getAttribute('data-partial')).toBe('true');
  fireEvent.click(row);
  expect(select).toHaveBeenCalledWith(messages.slice(0, 2), false);
});

it('scopes commands to the currently mounted list and dispatches delete once', () => {
  const remove = vi.fn();
  function List({ shown }) {
    useShownMail({ shown, origin: 'inbox', scope: 'starred', keyOf, store: useMailStore });
    useDeleteShortcut('selection', remove);
    return null;
  }
  const { rerender, unmount } = render(<List shown={messages} />);
  rerender(<List shown={messages.slice(1)} />);
  expect(visibleMail()).toEqual(messages.slice(1));
  expect(window.dispatchEvent(new Event('mail:delete-selection', { cancelable: true }))).toBe(false);
  expect(remove).toHaveBeenCalledOnce();
  unmount();
  expect(visibleMail()).toBeUndefined();
  expect(window.dispatchEvent(new Event('mail:delete-selection', { cancelable: true }))).toBe(true);
});

it('saves the resolved native scope without retaining credentials in views', () => {
  const definition = viewDefFromRequest(
    {
      query: 'report',
      sender: 'ann',
      to: 'accounts@x.test',
      subject: 'march',
      exclude: ['old'],
      dateFrom: 1,
      dateTo: 2000,
      hasAttachments: true,
      unread: true,
      targets: [
        { accountId: 'a', account: { password: 'never save this' }, localMailboxes: ['Receipts', 'Inbox'] },
        { accountId: 'b', localMailboxes: ['Inbox', 'Receipts'] },
      ],
    },
    ['tag-id'],
    [{ fieldId: 'field-id', value: 'ready' }],
  );
  expect(definition).toMatchObject({
    accounts: ['a', 'b'],
    mailboxes: ['Inbox', 'Receipts'],
    to: 'accounts@x.test',
    subject: 'march',
    excludeTerms: ['old'],
    tags: ['tag-id'],
    unread: true,
    fields: [{ fieldId: 'field-id', op: 'is', value: 'ready' }],
  });
  expect(JSON.stringify(definition)).not.toContain('never save this');
});

it('cannot save a broader folder or transport scope than the executed search', () => {
  const inbox = { accountId: 'a', localMailboxes: ['Inbox'] };
  const all = { accountId: 'b', localMailboxes: null };
  const save = (targets, location = 'all') => viewDefFromRequest({ targets, location }, [], []);
  expect(save([all])).toMatchObject({ mailboxes: [] });
  expect(save([inbox, all])).toEqual({ unsupported: ['folder'] });
  expect(save([inbox, { accountId: 'b', localMailboxes: ['Receipts'] }])).toEqual({
    unsupported: ['folder'],
  });
  expect(save([{ accountId: 'b', localMailboxes: [] }])).toEqual({ unsupported: ['folder'] });
  expect(save([inbox], 'local')).toEqual({ unsupported: ['local'] });
  expect(save([all], 'server')).toEqual({ unsupported: ['server'] });
  expect(save([])).toEqual({ unsupported: ['accounts'] });
});
