// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SearchBar } from '../../../components/SearchBar';
import { EmailList } from '../../../components/EmailList';
import { useSearchStore } from '../../../stores/searchStore';
import { useTagStore } from '../../../stores/tagStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { selectionKey } from '../../../stores/slices/unifiedHelpers';
import { useMailStore } from '../../../stores/mailStore';
import { useViewHideStore } from '../../../stores/viewHideStore';
import { useViewStore } from '../../../stores/viewStore';
import { MailGrid } from '../../workspace/MailGrid';
import { DateSelection } from '../DateSelection';
import { viewDefFromRequest } from '../../../utils/viewDefFromSearch';
import { useShownMail, useDeleteShortcut } from '../VisibleMail';
import { visibleMail } from '../../../utils/visibleMail';

// Vite aliases the primitives in packaged builds. Exercise the same search
// component here, replacing only the call that would contact a mail service.
const reviewMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../components/ui/primitives.js', async (original) => ({
  ...(await original()),
  SearchControls: (await import('../../workspace/Search')).SearchControls,
  ReviewMailList: function Review(props) {
    React.useEffect(() => {
      reviewMounts.count += 1;
    }, []);
    return <MailGrid {...props} />;
  },
}));

const suggest = vi.hoisted(() => vi.fn());
vi.mock('../../../services/searchSuggestions', () => ({ fetchSearchSuggestions: suggest }));

const settings = useSettingsStore.getState();
const search = useSearchStore.getState();
const mail = useMailStore.getState();
const tags = useTagStore.getState();
const run = vi.fn();

beforeEach(() => {
  suggest.mockResolvedValue([]);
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

describe('Recent keeps a search that ran while typing', () => {
  const field = () => screen.getByTestId('mail-search-input');
  const type = (value) => fireEvent.change(field(), { target: { value } });
  const recent = () => useSettingsStore.getState().searchHistory;
  const ran = async (times) => {
    await waitFor(() => expect(run).toHaveBeenCalledTimes(times));
    await act(async () => {});
  };
  beforeEach(() => useSettingsStore.setState({ searchHistory: ['travel'] }));

  it('is first in Recent when that opens right away', async () => {
    render(<SearchBar />);
    type('invoice');
    await ran(1);
    fireEvent.click(screen.getByTestId('search-history-button'));
    expect(screen.getAllByTestId('search-recent').map((row) => row.textContent)).toEqual(['invoice', 'travel']);
  });

  it('is kept when the search is cleared, or its box closes', async () => {
    const { unmount } = render(<SearchBar />);
    type('invoice');
    await ran(1);
    fireEvent.click(screen.getByTestId('search-clear'));
    expect(recent()).toEqual(['invoice', 'travel']);
    type('budget');
    await ran(2);
    unmount();
    expect(recent()).toEqual(['budget', 'invoice', 'travel']);
  });

  it('is kept once it has stood for a moment, never the half-typed word before it', async () => {
    render(<SearchBar />);
    type('inv');
    await ran(1);
    type('invoice');
    await ran(2);
    expect(recent()).toEqual(['travel']);
    await waitFor(() => expect(recent()).toEqual(['invoice', 'travel']), { timeout: 4000 });
  });

  it('keeps the picked suggestion, not the letters typed to find it', async () => {
    suggest.mockResolvedValue([{ kind: 'sender', key: 's', tags: ['from:ann@acme.test'], label: 'Ann', detail: 'ann@acme.test', count: 1 }]);
    render(<SearchBar />);
    act(() => field().focus());
    type('ann');
    await ran(1);
    fireEvent.click(await screen.findByTestId('search-suggestion'));
    expect(recent()).toEqual(['from:ann@acme.test', 'travel']);
    await ran(2);
  });

  it('has nothing to keep once the words are deleted', async () => {
    render(<SearchBar />);
    type('invoice');
    await ran(1);
    type('');
    await ran(2);
    fireEvent.click(screen.getByTestId('search-history-button'));
    expect(recent()).toEqual(['travel']);
  });
});

it('applies the date preset and starred option as they are picked, and keeps them on dismiss', async () => {
  render(<SearchBar />);
  fireEvent.click(screen.getByTestId('search-filters-toggle'));
  const sheet = within(screen.getByRole('dialog'));
  fireEvent.click(sheet.getByRole('checkbox', { name: /Starred/i }));
  fireEvent.click(sheet.getByRole('button', { name: /week/i }));
  await waitFor(() => expect(run).toHaveBeenCalledWith({ recordHistory: false }));
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const { starred, dateFrom, dateTo } = useSearchStore.getState().searchFilters;
  expect(starred).toBe(true);
  expect(Date.parse(dateTo) - Date.parse(dateFrom)).toBe(6 * 86400000);
});

describe('the filters\' From field', () => {
  const openFilters = () => {
    render(<SearchBar />);
    fireEvent.click(screen.getByTestId('search-filters-toggle'));
    return within(screen.getByRole('dialog'));
  };
  const from = () => screen.getByTestId('search-sender');
  const type = (value) => fireEvent.change(from(), { target: { value } });
  const senderFilter = () => useSearchStore.getState().searchFilters.sender;

  it('searches while typing, once per pause, with the panel open', async () => {
    openFilters();
    type('to');
    type('tom');
    expect(run).not.toHaveBeenCalled();
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run).toHaveBeenCalledWith({ recordHistory: false });
    expect(senderFilter()).toBe('tom');
    expect(from().value).toBe('tom');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('keeps the words being typed in the search field', async () => {
    render(<SearchBar />);
    fireEvent.change(screen.getByTestId('mail-search-input'), { target: { value: 'invoice' } });
    fireEvent.click(screen.getByTestId('search-filters-toggle'));
    type('tom');
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(useSearchStore.getState().searchQuery).toBe('invoice');
  });

  it('offers senders, and a pick becomes a keyword', async () => {
    suggest.mockResolvedValue([
      { kind: 'sender', key: 'sender:tomas@acme.test', tags: [], label: 'Tomas P', detail: 'tomas@acme.test', count: 3 },
      { kind: 'term', key: 'term:tomorrow', tags: [], label: 'tomorrow', detail: '', count: 1 },
    ]);
    const sheet = openFilters();
    fireEvent.focus(from());
    type('tom');
    const list = within(await sheet.findByRole('listbox', { name: 'From (sender)' }));
    expect(list.getAllByRole('option').map((option) => option.textContent)).toEqual(['Tomas Ptomas@acme.test3']);
    fireEvent.click(list.getByRole('option'));
    expect(senderFilter()).toBe('tomas@acme.test');
    expect(from().value).toBe('');
    expect(sheet.getByRole('button', { name: 'Remove tomas@acme.test' })).toBeTruthy();
  });

  it('takes several keywords, each with its own remove in the panel and under the search field', async () => {
    const sheet = openFilters();
    for (const name of ['tom', 'tommy', 'ann']) {
      type(name);
      fireEvent.keyDown(from(), { key: 'Enter' });
    }
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(senderFilter()).toBe('tom || tommy || ann');
    fireEvent.click(sheet.getByRole('button', { name: 'Remove tommy' }));
    expect(senderFilter()).toBe('tom || ann');
    fireEvent.click(screen.getByRole('button', { name: 'Clear From: tom' }));
    expect(senderFilter()).toBe('ann');
    expect(screen.getByRole('button', { name: 'Clear From: ann' })).toBeTruthy();
  });

  it('Clear all filters empties the ones under the search field at once, and keeps the words', async () => {
    useSearchStore.setState({ searchQuery: 'invoice', searchActive: true });
    const sheet = openFilters();
    fireEvent.click(sheet.getByRole('checkbox', { name: /Starred/i }));
    type('tom');
    expect(screen.getByRole('button', { name: 'Clear From: tom' })).toBeTruthy();
    run.mockClear();
    fireEvent.click(sheet.getByRole('button', { name: 'Clear all filters' }));
    expect(document.querySelector('.desk-search-active')).toBeNull();
    expect(from().value).toBe('');
    expect(useSearchStore.getState().searchFilters).toMatchObject({ sender: '', starred: false });
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(useSearchStore.getState().searchQuery).toBe('invoice');
  });

  it('puts filters past one line behind a … button, whose Clear all clears them all', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(80);
    useSearchStore.setState({ searchQuery: 'invoice', searchFilters: { ...search.searchFilters, sender: 'tom || ann', starred: true, folder: 'all' } });
    render(<SearchBar />);
    fireEvent.click(document.querySelector('.desk-search-active [aria-haspopup=dialog]'));
    const sheet = within(screen.getByRole('dialog', { name: 'Filters' }));
    expect(sheet.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['From: tom', 'From: ann', 'Starred']);
    fireEvent.click(sheet.getByRole('button', { name: 'Clear all' }));
    expect(useSearchStore.getState().searchFilters).toMatchObject({ sender: '', starred: false, folder: 'all' });
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(useSearchStore.getState().searchQuery).toBe('invoice');
    spy.mockRestore();
  });

  it('Clear all filters with nothing set runs no search', async () => {
    const sheet = openFilters();
    fireEvent.click(sheet.getByRole('button', { name: 'Clear all filters' }));
    await pause();
    expect(run).not.toHaveBeenCalled();
  });
});

it('puts the cursor in the search field as it opens, on a phone too', () => {
  document.documentElement.dataset.shell = 'mobile';
  try {
    render(<EmailList />);
    fireEvent.click(screen.getByTestId('mail-search-toggle'));
    expect(document.activeElement).toBe(screen.getByTestId('mail-search-input'));
  } finally { delete document.documentElement.dataset.shell; }
});

it('marks the leading icon, so the narrow field drops its spinner too and stays one line', () => {
  useSearchStore.setState({ isSearching: true });
  const { container } = render(<SearchBar />);
  const field = container.querySelector('.review-search');
  expect(field.firstElementChild.className).toBe('review-search-lead');
  expect(readFileSync('src/ui/workspace/responsive.css', 'utf8')).toMatch(/& \.review-search-lead \{ display: none; \}/);
});

const messages = [
  { uid: 1, subject: 'First', date: '2025-02-01T10:00:00', flags: [] },
  { uid: 2, messageId: '<message-two@test>', subject: 'Second', date: '2025-02-02T10:00:00', flags: [] },
  { uid: 3, subject: 'Older', date: '2024-12-01T10:00:00', flags: [] },
];
const keyOf = (m) => m.uid;

it('keeps the query editable while results arrive, and cancels pending edits when leaving search', async () => {
  render(<EmailList />);
  fireEvent.click(screen.getByTestId('mail-search-toggle'));
  const field = screen.getByTestId('mail-search-input');
  fireEvent.change(field, { target: { value: 'invo' } });
  fireEvent.change(field, { target: { value: 'invoice' } });
  await waitFor(() => expect(useSearchStore.getState().searchQuery).toBe('invoice'));
  expect(run).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe('invoice');
  fireEvent.change(field, { target: { value: 'invoice #2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByTestId('mail-search-input')).toBeNull());
  expect(useSearchStore.getState().searchQuery).toBe('');
  expect(run).toHaveBeenCalledTimes(1);
});

const pause = (ms = 500) => act(() => new Promise((done) => setTimeout(done, ms)));
const typeInSearch = (value) => {
  render(<EmailList />);
  fireEvent.click(screen.getByTestId('mail-search-toggle'));
  fireEvent.change(screen.getByTestId('mail-search-input'), { target: { value } });
};

it.each([
  ['a clear from elsewhere', () => act(() => useSearchStore.getState().clearSearch())],
  ['the search button', () => fireEvent.click(screen.getByTestId('mail-search-toggle'))],
  ['a saved view', () => act(() => {
    useSearchStore.getState().clearSearch();
    useViewStore.setState({ activeViewId: 'v', views: [{ id: 'v', name: 'V', def: {} }] });
    useSearchStore.getState().showRows([]);
  })],
])('does not run a pending search after %s', async (_, leave) => {
  typeInSearch('invoice');
  await pause(200);
  leave();
  await pause();
  act(() => useViewStore.setState({ activeViewId: null, views: [] }));
  expect(run).not.toHaveBeenCalled();
  expect(useSearchStore.getState().searchQuery).toBe('');
});

it.each(['list', 'explorer'])('keeps the box open when its text is emptied (%s)', async (emailListView) => {
  useSettingsStore.setState({ emailListView });
  useSearchStore.setState({ performSearch: search.performSearch });
  // In the List: a search opened elsewhere, as Settings > Unsubscribe does.
  if (emailListView === 'list') {
    useSearchStore.setState({ searchActive: true, searchQuery: 'invoice' });
    render(<EmailList />);
  } else typeInSearch('invoice');
  await pause();
  const field = screen.getByTestId('mail-search-input');
  fireEvent.change(field, { target: { value: 'inv' } });
  await pause();
  if (emailListView === 'list') fireEvent.click(screen.getByTestId('search-tag-remove'));
  await pause(50);
  fireEvent.change(field, { target: { value: '' } });
  await pause();
  await pause(900);
  await pause(50);
  expect(useSearchStore.getState().searchActive).toBe(false);
  expect(screen.getByTestId('mail-search-input')).toBe(field);
});

it('waits for the input method to commit a word before it searches', async () => {
  render(<SearchBar />);
  const field = screen.getByTestId('mail-search-input');
  fireEvent.compositionStart(field);
  fireEvent.change(field, { target: { value: 'せいき' } });
  await pause();
  expect(run).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: '請求' } });
  fireEvent.compositionEnd(field);
  await pause();
  expect(run).toHaveBeenCalledTimes(1);
  expect(useSearchStore.getState().searchQuery).toBe('請求');
});

it('offers Save view only for usable results and reveals the storage counts on demand', () => {
  render(<SearchBar />);
  expect(screen.getByTestId('save-search-as-view').disabled).toBe(true);
  act(() => useSearchStore.setState({
    searchActive: true, searchQuery: 'invoice', searchResults: messages, searchLaneMs: { local: 250 },
  }));
  expect(screen.getByTestId('save-search-as-view').disabled).toBe(false);
  const summary = screen.getByRole('button', { name: '3 matches' });
  expect(summary.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(summary);
  expect(screen.getByTestId('search-lane-local').textContent).toContain('250 ms');
  fireEvent.click(screen.getByTestId('save-search-as-view'));
  expect(document.activeElement).toBe(screen.getByTestId('save-view-name'));
});

it('cannot save stale results during the pause after editing a query', () => {
  useSearchStore.setState({ searchActive: true, searchQuery: 'invoice', searchResults: messages });
  render(<SearchBar />);
  const save = screen.getByTestId('save-search-as-view');
  expect(save.disabled).toBe(false);
  fireEvent.change(screen.getByTestId('mail-search-input'), { target: { value: 'march' } });
  expect(save.disabled).toBe(true);
});

it('keeps the typed search when a committed filter is removed', async () => {
  useSearchStore.setState({ searchActive: true, searchQuery: 'from:ann', searchResults: messages });
  render(<SearchBar />);
  const field = screen.getByTestId('mail-search-input');
  fireEvent.change(field, { target: { value: 'invoice' } });
  await waitFor(() => expect(useSearchStore.getState().searchQuery).toBe('from:ann invoice'));
  fireEvent.click(screen.getByTestId('search-tag-remove'));
  expect(field.value).toBe('invoice');
  expect(useSearchStore.getState().searchQuery).toBe('invoice');
});

it('shows the folder selected by the query operator even when the mailbox is Inbox', () => {
  useSearchStore.setState({ searchActive: true, searchQuery: 'in:sent invoice', searchResults: messages });
  render(<SearchBar />);
  expect(screen.getByTestId('search-scope').textContent).toContain('Sent');
  fireEvent.click(screen.getByTestId('search-count'));
  expect(screen.getByTestId('search-summary').textContent).toContain('Sent');
});

it('opens the current scope and applies a new source as it is picked', async () => {
  render(<SearchBar />);
  fireEvent.click(screen.getByRole('button', { name: /All folders/i }));
  const sheet = within(screen.getByRole('dialog'));
  fireEvent.click(sheet.getByRole('button', { name: 'Server' }));
  expect(useSearchStore.getState().searchFilters.location).toBe('server');
  expect(screen.getByRole('button', { name: /All folders.*Server/i })).toBeTruthy();
});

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

it('draws no dot on the Filters and view button while view mail is hidden', () => {
  expect(readFileSync('src/ui/mail/list.css', 'utf8')).not.toMatch(/\[data-hiding[^{]*::(before|after)/);
});

it('turns the timeline on and off with a switch that leaves the view alone', () => {
  useSettingsStore.setState({
    emailListView: 'list', emailListGrouping: 'chronological', threadMode: 'flat', listTimelineVisible: false,
  });
  useMailStore.setState({
    accounts: [{ id: 'account', email: 'account@example.test' }],
    sortedEmails: messages, emails: messages, totalEmails: messages.length, loading: false,
  });
  render(<EmailList />);
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Filters and view' }));
  const show = () => fireEvent.click(screen.getByRole('button', { name: 'Show 3 emails' }));
  const timeline = () => within(screen.getByRole('dialog')).queryByRole('switch', { name: 'Timeline' });
  open();
  expect(timeline().getAttribute('aria-checked')).toBe('false');
  fireEvent.click(timeline());
  show();
  expect(useSettingsStore.getState().listTimelineVisible).toBe(true);
  // The views offered are ways to arrange the list; the timeline is not one of them.
  open();
  expect(timeline().getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: /^View\s*List/ }));
  expect(within(screen.getByRole('dialog')).queryByText('Timeline')).toBeNull();
  // Senders has no months to run beside: no switch there, and the choice is kept for the list.
  fireEvent.click(screen.getByRole('button', { name: 'Senders' }));
  expect(timeline()).toBeNull();
  show();
  expect(useSettingsStore.getState()).toMatchObject({ emailListGrouping: 'sender', listTimelineVisible: true });
  fireEvent.click(screen.getByRole('button', { name: 'Clear Senders' }));
  expect(useSettingsStore.getState()).toMatchObject({ emailListGrouping: 'chronological', listTimelineVisible: true });
  fireEvent.click(screen.getByRole('button', { name: 'Clear Timeline' }));
  expect(useSettingsStore.getState().listTimelineVisible).toBe(false);
});

it('says which close words a search with no exact match shows', () => {
  useSearchStore.setState({
    searchActive: true, isSearching: false, searchQuery: 'tailesyn', searchResults: messages,
    searchCloseMatch: { query: 'taliesyn', sender: null, label: 'taliesyn' },
  });
  render(<SearchBar />);
  expect(screen.getByTestId('search-close-match').textContent).toBe('No exact match. Showing results for “taliesyn”.');
});

// The filter preview counts the list the person will see, so it follows the hide state while open.
it('recounts the filter preview when the hidden view mail changes', () => {
  const hide = useViewHideStore.getState();
  useSettingsStore.setState({ emailListView: 'list', emailListGrouping: 'chronological', threadMode: 'flat', hideViewMail: true });
  useMailStore.setState({
    accounts: [{ id: 'account', email: 'account@example.test' }],
    sortedEmails: messages,
    emails: messages,
    totalEmails: messages.length,
    loading: false,
  });
  try {
    render(<EmailList />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters and view' }));
    expect(screen.getByRole('button', { name: 'Show 3 emails' })).toBeTruthy();
    act(() => useViewHideStore.setState({ keys: new Set(['account|INBOX|1']) }));
    expect(screen.getByRole('button', { name: 'Show 2 emails' })).toBeTruthy();
  } finally {
    useViewHideStore.setState(hide);
  }
});

// A new list (entering or leaving search) starts fresh; refining the same list keeps its state.
// The Settings window keeps its own list of views: one saved there while it is open is only on the daemon.
it('asks for the views again when the sheet that hides their mail opens', async () => {
  const { useViewStore } = await import('../../../stores/viewStore');
  const before = useViewStore.getState();
  const loadViews = vi.fn(async () => []);
  useViewStore.setState({
    views: [{ id: 'v1', name: 'Invoices' }], activeViewId: null, loadViews, loadPickerMembers: vi.fn(async () => null),
  });
  try {
    render(<EmailList />);
    loadViews.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Filters and view' }));
    expect(loadViews).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    useViewStore.setState(before, true);
  }
});

it('remounts the list on entering search, not on a new run or the Unread toggle', () => {
  // unreadOnly lives in the mail store; useUiStore is only a selector over it.
  const unreadOnly = useMailStore.getState().unreadOnly;
  useSettingsStore.setState({ emailListView: 'list', emailListGrouping: 'chronological', threadMode: 'flat' });
  useMailStore.setState({
    accounts: [{ id: 'account', email: 'account@example.test' }],
    sortedEmails: messages,
    emails: messages,
    totalEmails: messages.length,
    loading: false,
  });
  try {
    render(<EmailList />);
    const before = reviewMounts.count;
    act(() => useSearchStore.setState({ searchActive: true, searchResults: messages, activeSearchId: 'one' }));
    expect(reviewMounts.count).toBe(before + 1);
    act(() => useSearchStore.setState({ activeSearchId: 'two' }));
    act(() => useMailStore.setState({ unreadOnly: true }));
    act(() => useMailStore.setState({ unreadOnly: false }));
    expect(reviewMounts.count).toBe(before + 1);
  } finally {
    useMailStore.setState({ unreadOnly });
  }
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
      onSelect={useMailStore.getState().setEmailsSelected}
      onReplace={useMailStore.getState().setSelection}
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
  // The label counts the whole conversation, not only the listed members.
  expect(row.getAttribute('aria-label')).toContain('1 of 3 selected');
  fireEvent.click(row);
  expect(select).toHaveBeenCalledWith(messages.slice(0, 2), false);
});

it('reads a thread as fully picked once every listed member is ticked', () => {
  const eligible = new Map(messages.slice(0, 2).map((m) => [m.uid, m]));
  const thread = { threadId: 'abc', messageCount: 3, emails: messages, lastEmail: messages[2] };
  render(
    <MailGrid
      label="Inbox"
      rows={[{ type: 'thread', thread }]}
      rowKey={() => 'abc'}
      selKey={keyOf}
      eligible={eligible}
      selected={new Set([1, 2])}
      editing
      monthHeaders={new Set()}
      select={vi.fn()}
    />,
  );
  expect(screen.getByRole('row').getAttribute('data-partial')).toBeNull();
});

it('scopes commands to the currently mounted list and dispatches delete once', () => {
  const remove = vi.fn(() => true);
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

it('keeps ticked rows through a mid-load dip and prunes once the list settles', () => {
  function List({ shown, settling }) {
    useShownMail({ shown, origin: 'inbox', scope: 'all', keyOf, store: useMailStore, settling });
    return null;
  }
  const { rerender } = render(<List shown={messages} settling={false} />);
  useMailStore.getState().setSelection([1], messages);
  rerender(<List shown={[]} settling />);
  expect([...useMailStore.getState().selectedEmailIds]).toEqual([1]);
  rerender(<List shown={messages} settling={false} />);
  expect([...useMailStore.getState().selectedEmailIds]).toEqual([1]);
  rerender(<List shown={messages.slice(1)} settling={false} />);
  expect([...useMailStore.getState().selectedEmailIds]).toEqual([]);
});

// A declined Delete does nothing: the surface said no, so the app's raw delete must not run.
it('consumes the delete event even when the mounted surface declines', () => {
  const decline = vi.fn(() => false);
  function List() {
    useDeleteShortcut('selection', decline);
    return null;
  }
  render(<List />);
  const onCancel = vi.fn();
  expect(window.dispatchEvent(new CustomEvent('mail:delete-selection', { cancelable: true, detail: { onCancel } }))).toBe(false);
  expect(decline).toHaveBeenCalledOnce();
  // DuoBar ticked rows for the review: a decline gives back the selection they replaced.
  expect(onCancel).toHaveBeenCalledOnce();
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
