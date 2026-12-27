// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const harness = vi.hoisted(() => ({
  mailState: null,
  settingsState: null,
  cachedMailboxes: {},
  runs: [],
  startMailSearch: vi.fn(),
  cancelMailSearch: vi.fn(),
  ensureFreshToken: vi.fn(async account => account),
  hasValidCredentials: vi.fn(account => !!(account?.password || account?.oauth2AccessToken)),
  getAccountCacheMailboxes: vi.fn(accountId => harness.cachedMailboxes[accountId] || null),
  fetchSearchSuggestions: vi.fn(async () => []),
}));

vi.mock('lucide-react', () => {
  const icon = name => props => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, { get: (_target, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))), has: () => true });
});
vi.mock('framer-motion', () => ({
  useIsPresent: () => true,
  AnimatePresence: ({ children }) => children,
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, ...props }, ref) => React.createElement('div', { ...props, ref }, children)),
  }),
}));
vi.mock('../../stores/mailStore', () => {
  const useMailStore = selector => selector(harness.mailState);
  useMailStore.getState = () => harness.mailState;
  return { useMailStore };
});
vi.mock('../../stores/accountStore', () => ({ useAccountStore: selector => selector(harness.mailState) }));
vi.mock('../../stores/settingsStore', () => {
  const hasPremiumAccess = profile => !!(profile?.hasSubscription && profile.premiumAccess);
  const useSettingsStore = selector => (selector ? selector(harness.settingsState) : harness.settingsState);
  useSettingsStore.getState = () => harness.settingsState;
  return {
    useSettingsStore,
    hasPremiumAccess,
    effectiveSearchMailboxConcurrency: state => (hasPremiumAccess(state?.billingProfile)
      ? Math.max(1, Math.min(5, Number(state.searchMailboxConcurrency) || 3))
      : 1),
  };
});
vi.mock('../../services/mailSearch.js', () => ({
  startMailSearch: (...args) => harness.startMailSearch(...args),
  cancelMailSearch: (...args) => harness.cancelMailSearch(...args),
}));
vi.mock('../../services/authUtils.js', () => ({
  ensureFreshToken: (...args) => harness.ensureFreshToken(...args),
  hasValidCredentials: (...args) => harness.hasValidCredentials(...args),
}));
vi.mock('../../services/cacheManager.js', () => ({
  getAccountCacheMailboxes: (...args) => harness.getAccountCacheMailboxes(...args),
}));
vi.mock('../../services/searchSuggestions', () => ({
  fetchSearchSuggestions: (...args) => harness.fetchSearchSuggestions(...args),
}));

const { SearchBar } = await import('../SearchBar.jsx');
const { useSearchStore } = await import('../../stores/searchStore.js');
const { useViewStore } = await import('../../stores/viewStore.js');

const box = path => ({ path, name: path, delimiter: '.', children: [] });
const premium = () => ({ hasSubscription: true, premiumAccess: true });
const row = (uid, subject, accountId, mailbox) => ({
  uid, subject, _accountId: accountId, _mailbox: mailbox, source: 'server-search',
  from: { address: 'sender@example.test' }, date: '2026-09-19T12:00:00Z',
});
const emit = (run, sequence, rows = []) => run.onProgress({
  searchId: run.request.searchId, sequence, lane: 'local', rows, completed: 0, total: 1,
  localMode: null, fallbackReason: null, coverage: null, failures: [], terminal: null, errorKey: null,
});
const startCurrent = async () => {
  useSearchStore.setState({
    searchQuery: 'invoice',
    searchFilters: { location: 'all', folder: 'current', sender: '', dateFrom: null, dateTo: null, hasAttachments: false },
  });
  await useSearchStore.getState().performSearch();
};

beforeEach(() => {
  useSearchStore.getState().clearSearch();
  harness.mailState = {
    activeAccountId: 'a', activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedFolder: 'INBOX',
    accounts: [
      { id: 'a', password: 'secret' },
      { id: 'b', password: 'secret' },
    ],
    mailboxes: [box('INBOX')],
    savedEmailIds: new Set(), backedUpKeys: new Set(), backedUpScopes: new Set(), backupConfigured: false,
    requestSettingsTab: vi.fn(),
  };
  harness.cachedMailboxes = { b: [box('INBOX'), box('Archive')] };
  harness.getAccountCacheMailboxes.mockImplementation(accountId => harness.cachedMailboxes[accountId] || null);
  harness.settingsState = {
    billingProfile: premium(), searchMailboxConcurrency: 3, searchHistory: [], filterHistoryPeriodDays: 30,
    removeSearchFromHistory: vi.fn(), clearSearchHistory: vi.fn(), addFilterUsage: vi.fn(),
    getPopularFilters: () => [], addSearchToHistory: vi.fn(),
  };
  harness.runs = [];
  harness.startMailSearch.mockReset().mockImplementation(async (request, onProgress) => {
    const run = { request, onProgress, unlisten: vi.fn() };
    harness.runs.push(run);
    return { unlisten: run.unlisten };
  });
  harness.cancelMailSearch.mockReset().mockResolvedValue(undefined);
  harness.fetchSearchSuggestions.mockReset().mockResolvedValue([]);
  harness.ensureFreshToken.mockReset().mockImplementation(async account => account);
  harness.hasValidCredentials.mockReset().mockImplementation(account => !!(account?.password || account?.oauth2AccessToken));
  useSearchStore.setState({
    searchQuery: '', searchFilters: { location: 'all', folder: 'current', sender: '', dateFrom: null, dateTo: null, hasAttachments: false },
    searchActive: false, searchResults: [], isSearching: false, searchProgress: null, searchIndexCoverage: null,
    searchFallback: null, searchError: null, activeSearchId: null, searchGeneration: 0, lastSequence: 0, searchSnapshot: null,
  });
});
afterEach(() => {
  cleanup();
  useSearchStore.getState().clearSearch();
  useViewStore.setState({ activeViewId: null });
});

describe('SearchBar search lifecycle', () => {
  it('restarts a current search from All Inboxes into the active account mailbox', async () => {
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    expect(harness.runs).toHaveLength(1);
    emit(harness.runs[0], 1, [row(1, 'old unified row', 'a', 'INBOX')]);
    expect(useSearchStore.getState().searchResults.map(email => email.subject)).toEqual(['old unified row']);
    const oldId = harness.runs[0].request.searchId;

    harness.mailState = {
      ...harness.mailState,
      activeAccountId: 'b', activeMailbox: 'Archive', unifiedInbox: false,
      mailboxes: [box('Archive')],
    };
    view.rerender(<SearchBar />);

    await waitFor(() => expect(harness.runs).toHaveLength(2));
    expect(harness.cancelMailSearch).toHaveBeenCalledWith(oldId);
    expect(harness.runs[1].request.targets.map(target => [target.accountId, target.localMailboxes, target.serverMailboxes])).toEqual([
      ['b', ['Archive'], ['Archive']],
    ]);
    emit(harness.runs[0], 2, [row(2, 'late unified row', 'a', 'INBOX')]);
    expect(useSearchStore.getState().searchResults).toEqual([]);
  });
  it('restarts and cancels a search when its unified group changes', async () => {
    harness.settingsState = { ...harness.settingsState, accountGroups: { a: 'Personal', b: 'Work' } };
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    expect(harness.runs[0].request.targets.map(target => target.accountId)).toEqual(['a', 'b']);
    emit(harness.runs[0], 1, [row(1, 'outside Work', 'a', 'INBOX')]);
    const oldId = harness.runs[0].request.searchId;

    harness.mailState = { ...harness.mailState, unifiedGroup: 'Work' };
    view.rerender(<SearchBar />);
    await waitFor(() => expect(harness.runs).toHaveLength(2));
    expect(harness.cancelMailSearch).toHaveBeenCalledWith(oldId);
    expect(harness.runs[1].request.targets.map(target => target.accountId)).toEqual(['b']);
    expect(useSearchStore.getState().searchResults).toEqual([]);
    emit(harness.runs[0], 2, [row(2, 'late outside Work', 'a', 'INBOX')]);
    expect(useSearchStore.getState().searchResults).toEqual([]);

    harness.settingsState = { ...harness.settingsState, accountGroups: { a: 'Work', b: 'Work' } };
    view.rerender(<SearchBar />);
    await waitFor(() => expect(harness.runs).toHaveLength(3));
    expect(harness.runs[2].request.targets.map(target => target.accountId)).toEqual(['a', 'b']);
  });
  it('suggests senders only from the open group', async () => {
    harness.mailState = { ...harness.mailState, unifiedGroup: 'Work' };
    harness.settingsState = { ...harness.settingsState, accountGroups: { a: 'Personal', b: 'Work' } };
    render(<SearchBar />);
    fireEvent.change(document.querySelector('[data-testid="mail-search-input"]'), { target: { value: 'alice' } });
    await waitFor(() => expect(harness.fetchSearchSuggestions).toHaveBeenCalled());
    expect(harness.fetchSearchSuggestions.mock.lastCall[0].accounts).toEqual(['b']);
  });
  it('does not suggest senders when the group has no accounts', async () => {
    harness.mailState = { ...harness.mailState, unifiedGroup: 'Missing' };
    harness.settingsState = { ...harness.settingsState, accountGroups: { a: 'Personal', b: 'Work' } };
    render(<SearchBar />);
    fireEvent.change(document.querySelector('[data-testid="mail-search-input"]'), { target: { value: 'alice' } });
    await new Promise(resolve => setTimeout(resolve, 160));
    expect(harness.fetchSearchSuggestions).not.toHaveBeenCalled();
  });

  it('restarts with the effective entitlement limit and preserves the saved Premium value', async () => {
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    expect(harness.runs[0].request.concurrency).toBe(3);

    harness.settingsState = { ...harness.settingsState, searchMailboxConcurrency: 5 };
    view.rerender(<SearchBar />);
    await waitFor(() => expect(harness.runs).toHaveLength(2));
    expect(harness.runs[1].request.concurrency).toBe(5);

    harness.settingsState = { ...harness.settingsState, billingProfile: null };
    view.rerender(<SearchBar />);
    await waitFor(() => expect(harness.runs).toHaveLength(3));
    expect(harness.runs[2].request.concurrency).toBe(1);
    expect(harness.settingsState.searchMailboxConcurrency).toBe(5);

    harness.settingsState = { ...harness.settingsState, billingProfile: premium() };
    view.rerender(<SearchBar />);
    await waitFor(() => expect(harness.runs).toHaveLength(4));
    expect(harness.runs[3].request.concurrency).toBe(5);
  });

  it('restarts when entitlement changes even if both effective limits are one', async () => {
    harness.settingsState = { ...harness.settingsState, billingProfile: null, searchMailboxConcurrency: 1 };
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    expect(harness.runs[0].request.concurrency).toBe(1);

    harness.settingsState = { ...harness.settingsState, billingProfile: premium() };
    view.rerender(<SearchBar />);
    await waitFor(() => expect(harness.runs).toHaveLength(2));
    expect(harness.runs[1].request.concurrency).toBe(1);
    expect(harness.cancelMailSearch).toHaveBeenCalledWith(harness.runs[0].request.searchId);
  });

  it('does not restart an explicit all-folders search for a same-account mailbox switch', async () => {
    harness.mailState = {
      ...harness.mailState,
      unifiedInbox: false, activeMailbox: 'INBOX', mailboxes: [box('INBOX'), box('Archive')],
    };
    const view = render(<SearchBar />);
    useSearchStore.setState({
      searchQuery: 'invoice',
      searchFilters: { location: 'all', folder: 'all', sender: '', dateFrom: null, dateTo: null, hasAttachments: false },
    });
    await act(async () => { await useSearchStore.getState().performSearch(); });
    expect(harness.runs).toHaveLength(1);

    harness.mailState = { ...harness.mailState, activeMailbox: 'Archive' };
    view.rerender(<SearchBar />);
    await act(async () => { await Promise.resolve(); });

    expect(harness.runs).toHaveLength(1);
    expect(harness.cancelMailSearch).not.toHaveBeenCalled();
  });

  it('opens the index settings and offers the Premium speed-up only to free users', () => {
    harness.settingsState = { ...harness.settingsState, billingProfile: null, searchMailboxConcurrency: 5 };
    harness.mailState.requestSettingsTab = vi.fn();
    const view = render(<SearchBar />);
    act(() => useSearchStore.setState({ searchActive: true, searchFallback: 'unavailable' }));

    const openIndex = document.querySelector('[data-testid="search-fallback-index"]');
    const upgrade = document.querySelector('[data-testid="search-fallback-upgrade"]');
    const unavailable = document.querySelector('[data-testid="search-fallback-unavailable"]');
    expect(openIndex).not.toBeNull();
    expect(upgrade).not.toBeNull();
    expect(unavailable.textContent).toContain('The search index is unavailable, so Search is reading saved folders directly.');
    expect(openIndex.textContent).toBe('Search index settings');
    expect(upgrade.textContent).toBe('Upgrade for faster multi-folder search');
    expect(unavailable.textContent).not.toContain('search.fallback.');
    act(() => useSearchStore.setState({ searchFallback: 'building' }));
    expect(document.querySelector('[data-testid="search-fallback-building"]')?.textContent)
      .toContain('Indexed results are still being built. Search is reading the folders not indexed yet.');
    act(() => useSearchStore.setState({ searchFallback: 'recovering' }));
    expect(document.querySelector('[data-testid="search-fallback-recovering"]')?.textContent)
      .toContain('The search index is recovering automatically. Search reads saved folders directly while it repairs.');
    act(() => useSearchStore.setState({ searchFallback: 'error' }));
    expect(document.querySelector('[data-testid="search-fallback-error"]')?.textContent)
      .toContain('Search could not use the index because recovery hit a problem. Search is reading saved folders directly. Retry from Search Index settings.');
    act(() => useSearchStore.setState({ searchFallback: 'unavailable' }));
    fireEvent.click(openIndex);
    fireEvent.click(upgrade);
    expect(harness.mailState.requestSettingsTab).toHaveBeenNthCalledWith(1, 'storage');
    expect(harness.mailState.requestSettingsTab).toHaveBeenNthCalledWith(2, 'billing');

    harness.settingsState = { ...harness.settingsState, billingProfile: premium() };
    view.rerender(<SearchBar />);
    act(() => useSearchStore.setState({ searchFallback: 'building' }));
    expect(document.querySelector('[data-testid="search-fallback-upgrade"]')).toBeNull();
  });
});

describe('the results summary', () => {
  it('names the unified folder, never the internal UNIFIED mailbox, and says how long the search took', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    clock.mockReturnValue(1_234);
    act(() => harness.runs[0].onProgress({
      searchId: harness.runs[0].request.searchId, sequence: 1, lane: 'local',
      rows: [row(1, 'hit', 'a', 'INBOX')], completed: 1, total: 1, localMode: null, fallbackReason: null,
      coverage: null, failures: [], terminal: 'complete', errorKey: null,
    }));
    const summary = view.getByTestId('search-summary').textContent;
    expect(summary).toContain('Found 1 results in Inbox across all accounts');
    expect(summary).not.toContain('UNIFIED');
    // No lane times on the frame: the whole search's, under a second in ms.
    expect(view.getByTestId('search-duration').textContent).toBe('234 ms');
    clock.mockRestore();
  });

  it('times each lane the daemon ran, in seconds from one up and never as a grouped ms count', async () => {
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    act(() => harness.runs[0].onProgress({
      searchId: harness.runs[0].request.searchId, sequence: 1, lane: null,
      rows: [row(1, 'hit', 'a', 'INBOX')], completed: 1, total: 1, localMode: null, fallbackReason: null,
      coverage: null, failures: [], terminal: 'complete', errorKey: null,
      localMs: 120, serverMs: 7355,
    }));
    // No vault rows: the vault lane says only how long it looked.
    expect(view.getByTestId('search-lane-local').textContent).toBe('Vault 120 ms');
    expect(view.getByTestId('search-lane-server').textContent).toBe('Server 1 · 7.36 s');
    act(() => useSearchStore.setState({ searchLaneMs: { local: 1500, server: null } }));
    expect(view.getByTestId('search-lane-local').textContent).toBe('Vault 1.50 s');
    // A lane that did not run and found nothing is left out.
    act(() => useSearchStore.setState({ searchLaneMs: { local: null, server: 900 }, searchResults: [] }));
    expect(view.queryByTestId('search-lane-local')).toBeNull();
  });

  it('counts each source against how many messages that lane read', async () => {
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    const local = { ...row(1, 'hit', 'a', 'INBOX'), source: 'local' };
    act(() => harness.runs[0].onProgress({
      searchId: harness.runs[0].request.searchId, sequence: 1, lane: 'local',
      rows: [local, row(2, 'hit', 'a', 'INBOX')], completed: 1, total: 2, localMode: null, fallbackReason: null,
      coverage: null, failures: [], terminal: null, errorKey: null,
    }));
    act(() => harness.runs[0].onProgress({
      searchId: harness.runs[0].request.searchId, sequence: 2, lane: null,
      rows: [], completed: 2, total: 2, localMode: null, fallbackReason: null,
      coverage: null, failures: [], terminal: 'complete', errorKey: null,
      localSearched: 10000, serverSearched: 2150,
    }));
    expect(view.getByTestId('search-lane-local').textContent).toBe('Vault 1/10,000');
    expect(view.getByTestId('search-lane-server').textContent).toBe('Server 1/2,150');
    // A lane with no total (it never reached a folder): its count stands alone.
    act(() => useSearchStore.setState({ searchSearched: { local: 10000, server: null } }));
    expect(view.getByTestId('search-lane-server').textContent).toBe('Server 1');
    // A source with no results and no time says nothing.
    act(() => useSearchStore.setState({ searchResults: useSearchStore.getState().searchResults.filter(e => e.source === 'local') }));
    expect(view.queryByTestId('search-lane-server')).toBeNull();
  });

  it('says how many saved emails the search read, from the index', async () => {
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    act(() => harness.runs[0].onProgress({
      searchId: harness.runs[0].request.searchId, sequence: 1, lane: 'local',
      rows: [row(1, 'hit', 'a', 'INBOX')], completed: 1, total: 1, localMode: 'index', fallbackReason: null,
      coverage: { indexed: 48000, total: 48000, complete: true, matched: 1, shown: 1 },
      failures: [], terminal: 'complete', errorKey: null,
    }));
    expect(view.getByTestId('search-summary').textContent)
      .toBe('Found 1 results in Inbox across all accounts from 48,000 emails');

    act(() => useSearchStore.setState({ searchIndexCoverage: { indexed: 100, total: 48000, complete: false, matched: 1, shown: 1 } }));
    expect(view.getByTestId('search-summary').textContent).not.toContain('from');
  });

  it('shows no duration while the search is still running', async () => {
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    expect(view.queryByTestId('search-duration')).toBeNull();
    expect(view.queryByTestId('search-lanes')).toBeNull();
  });

  it('shows the vault lane as soon as it lands, with the server still spinning', async () => {
    const view = render(<SearchBar />);
    await act(async () => { await startCurrent(); });
    const id = harness.runs[0].request.searchId;
    const local = { ...row(1, 'hit', 'a', 'INBOX'), source: 'local' };
    act(() => harness.runs[0].onProgress({
      searchId: id, sequence: 1, lane: 'local',
      rows: [local], completed: 1, total: 3, localMode: null, fallbackReason: null,
      coverage: null, failures: [], terminal: null, errorKey: null,
    }));
    act(() => harness.runs[0].onProgress({
      searchId: id, sequence: 2, lane: 'local',
      rows: [], completed: 0, total: 0, localMode: null, fallbackReason: null,
      coverage: null, failures: [], terminal: null, errorKey: null,
      localSearched: 8922, localMs: 294,
    }));
    // The vault's stats frame must not reset the server's folder progress.
    expect(useSearchStore.getState().searchProgress).toEqual({ done: 1, total: 3 });
    expect(view.getByTestId('search-lane-local').textContent).toBe('Vault 1/8,922 · 294 ms');
    expect(view.getByTestId('search-lane-server-pending')).toBeTruthy();
    expect(view.getByTestId('save-search-as-view')).toBeTruthy();

    act(() => harness.runs[0].onProgress({
      searchId: id, sequence: 3, lane: null,
      rows: [{ ...row(2, 'hit', 'a', 'INBOX'), source: 'server' }], completed: 3, total: 3,
      localMode: null, fallbackReason: null, coverage: null, failures: [], terminal: 'complete', errorKey: null,
      localSearched: 8922, serverSearched: 7179, localMs: 294, serverMs: 8520,
    }));
    expect(view.queryByTestId('search-lane-server-pending')).toBeNull();
    expect(view.getByTestId('search-lane-local').textContent).toBe('Vault 1/8,922 · 294 ms');
    expect(view.getByTestId('search-lane-server').textContent).toBe('Server 1/7,179 · 8.52 s');
  });
});

/// `showRows` sets `searchActive`, so every reader of that flag now also sees a
/// saved view. The search bar must not treat one as a search it can restart.
describe('a saved view on screen is not a search', () => {
  const showView = async () => {
    useViewStore.setState({ activeViewId: 'builtin-starred' });
    await act(async () => {
      useSearchStore.getState().showRows([row(1, 'starred row', 'a', 'INBOX')]);
    });
  };

  it('does not restart it as a search when the account changes', async () => {
    const view = render(<SearchBar />);
    await showView();
    expect(harness.runs).toHaveLength(0);

    harness.mailState = { ...harness.mailState, activeAccountId: 'b', activeMailbox: 'Archive', unifiedInbox: false };
    await act(async () => { view.rerender(<SearchBar />); });

    expect(harness.runs).toHaveLength(0);
    expect(useSearchStore.getState().searchResults.map(email => email.subject)).toEqual(['starred row']);
  });

  it('does not claim a search in the footer', async () => {
    const view = render(<SearchBar />);
    await showView();
    expect(view.container.textContent).not.toContain('search.foundResults');
    expect(view.queryByTestId('save-search-as-view')).toBeNull();
  });
});
