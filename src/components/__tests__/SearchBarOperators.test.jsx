// @vitest-environment jsdom
//
// The search box understands Gmail-style operators; nothing in the app said
// so. The help lists exactly what the parser takes, an example goes into the
// box, a one-time tip points at the help, and a recent search comes back with
// its operators.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SEARCH_OPERATORS } from '../../utils/searchQuery';
import { setLocale } from '../../i18n/index.js';

const harness = vi.hoisted(() => ({
  mailState: null,
  settingsState: null,
  runs: [],
  startMailSearch: vi.fn(),
}));

vi.mock('lucide-react', () => {
  const icon = name => props => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, { get: (_target, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))), has: () => true });
});
vi.mock('framer-motion', () => ({
  useIsPresent: () => true,
  AnimatePresence: ({ children }) => children,
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, initial, animate, exit, transition, ...props }, ref) => React.createElement('div', { ...props, ref }, children)),
  }),
}));
vi.mock('../../stores/mailStore', () => {
  const useMailStore = selector => selector(harness.mailState);
  useMailStore.getState = () => harness.mailState;
  return { useMailStore };
});
vi.mock('../../stores/accountStore', () => ({ useAccountStore: selector => selector(harness.mailState) }));
vi.mock('../../stores/settingsStore', () => {
  const useSettingsStore = selector => (selector ? selector(harness.settingsState) : harness.settingsState);
  useSettingsStore.getState = () => harness.settingsState;
  // setLocale writes the language here.
  useSettingsStore.setState = (patch) => {
    Object.assign(harness.settingsState, typeof patch === 'function' ? patch(harness.settingsState) : patch);
  };
  return {
    useSettingsStore,
    hasPremiumAccess: () => false,
    effectiveSearchMailboxConcurrency: () => 1,
  };
});
vi.mock('../../services/mailSearch.js', () => ({
  startMailSearch: (...args) => harness.startMailSearch(...args),
  cancelMailSearch: vi.fn(async () => {}),
}));
vi.mock('../../services/searchTargets.js', () => ({
  buildSearchTargets: async () => [{ accountId: 'a', localMailboxes: null, serverMailboxes: ['INBOX'] }],
  searchFolders: () => [],
  searchTrees: () => [],
  suggestionMailboxes: (mail, folder) => (folder === 'all' ? [] : [mail.unifiedInbox ? mail.unifiedFolder : mail.activeMailbox]),
}));

const { SearchBar } = await import('../SearchBar.jsx');
const { useSearchStore } = await import('../../stores/searchStore.js');

const input = () => screen.getByTestId('mail-search-input');
const tagTexts = () => screen.queryAllByTestId('search-tag-text').map(node => node.textContent);
const helpButton = () => screen.getByRole('button', { name: 'Search operators' });
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

beforeEach(() => {
  useSearchStore.getState().clearSearch();
  harness.mailState = {
    activeAccountId: 'a', activeMailbox: 'INBOX', unifiedInbox: false, unifiedFolder: 'INBOX',
    accounts: [{ id: 'a', password: 'secret' }], mailboxes: [],
    savedEmailIds: new Set(), backedUpKeys: new Set(), backedUpScopes: new Set(), backupConfigured: false,
  };
  harness.settingsState = {
    billingProfile: null, searchMailboxConcurrency: 1, searchHistory: [], filterHistoryPeriodDays: 30,
    removeSearchFromHistory: vi.fn(), clearSearchHistory: vi.fn(), addFilterUsage: vi.fn(),
    getPopularFilters: () => [], addSearchToHistory: vi.fn(),
    searchOperatorsHintSeen: true, markSearchOperatorsHintSeen: vi.fn(),
  };
  harness.runs = [];
  harness.startMailSearch.mockReset().mockImplementation(async (request, onProgress) => {
    harness.runs.push({ request, onProgress });
    return { unlisten: vi.fn() };
  });
});
afterEach(() => {
  cleanup();
  useSearchStore.getState().clearSearch();
});

describe('search operator help', () => {
  it('lists every operator the parser supports, with its example', () => {
    render(<SearchBar />);
    fireEvent.click(helpButton());

    const panel = screen.getByRole('dialog', { name: 'Search operators' });
    for (const { syntax, example } of SEARCH_OPERATORS) {
      expect(within(panel).getByText(syntax)).toBeTruthy();
      expect(within(panel).getByRole('button', { name: example })).toBeTruthy();
    }
  });

  it('adds a clicked example to the query as a tag and focuses the box', () => {
    render(<SearchBar />);
    fireEvent.change(input(), { target: { value: 'invoice' } });
    fireEvent.click(helpButton());
    fireEvent.click(screen.getByRole('button', { name: 'has:attachment' }));

    expect(tagTexts()).toEqual(['invoice', 'has:attachment']);
    expect(input().value).toBe('');
    expect(document.activeElement).toBe(input());
    expect(screen.queryByRole('dialog', { name: 'Search operators' })).toBeNull();

    fireEvent.click(helpButton());
    fireEvent.click(screen.getByRole('button', { name: 'is:unread' }));
    expect(tagTexts()).toEqual(['invoice', 'has:attachment', 'is:unread']);
  });

  it('closes on Escape and gives focus back to the help button', () => {
    render(<SearchBar />);
    fireEvent.click(helpButton());
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('dialog', { name: 'Search operators' })).toBeNull();
    expect(document.activeElement).toBe(helpButton());
  });
});

describe('search operator tip', () => {
  it('shows on focus until dismissed, and the dismissal persists', () => {
    harness.settingsState.searchOperatorsHintSeen = false;
    const view = render(<SearchBar />);
    fireEvent.focus(input());
    const hint = screen.getByTestId('search-operators-hint');
    expect(hint.textContent).toContain('from:');

    fireEvent.click(within(hint).getByRole('button', { name: 'Dismiss tip' }));
    expect(harness.settingsState.markSearchOperatorsHintSeen).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('search-operators-hint')).toBeNull();

    harness.settingsState.searchOperatorsHintSeen = true;
    view.unmount();
    render(<SearchBar />);
    fireEvent.focus(input());
    expect(screen.queryByTestId('search-operators-hint')).toBeNull();
  });

  it('is never shown once the help was opened', () => {
    harness.settingsState.searchOperatorsHintSeen = false;
    render(<SearchBar />);
    fireEvent.focus(input());
    expect(screen.getByTestId('search-operators-hint')).toBeTruthy();

    fireEvent.click(helpButton());
    expect(harness.settingsState.markSearchOperatorsHintSeen).toHaveBeenCalled();
    expect(screen.queryByTestId('search-operators-hint')).toBeNull();
  });

  it('does not show when already seen', () => {
    render(<SearchBar />);
    fireEvent.focus(input());
    expect(screen.queryByTestId('search-operators-hint')).toBeNull();
  });
});

describe('recent searches with operators', () => {
  it('saves the raw query when the search is submitted', async () => {
    render(<SearchBar />);
    fireEvent.change(input(), { target: { value: '  from:x has:attachment ' } });
    fireEvent.submit(input().closest('form'));
    await flush();

    expect(harness.settingsState.addSearchToHistory).toHaveBeenCalledWith('from:x has:attachment');
  });

  it('re-runs a recent search with its operators intact', async () => {
    harness.settingsState.searchHistory = ['from:x has:attachment'];
    render(<SearchBar />);
    fireEvent.focus(input());
    fireEvent.click(screen.getByText('from:x has:attachment'));
    await flush();
    await flush();

    expect(tagTexts()).toEqual(['from:x', 'has:attachment']);
    expect(harness.runs.at(-1).request).toMatchObject({ query: '', sender: 'x', hasAttachments: true });
  });
});

describe('a query set from outside the box', () => {
  // Settings > Unsubscribe opens a sender's mail by writing `from:` into the
  // store while this box may already be on screen; it must show that query.
  it('shows a query another view put in the store as tags, and a cleared one', () => {
    render(<SearchBar />);
    fireEvent.change(input(), { target: { value: 'old words' } });

    act(() => { useSearchStore.getState().setSearchQuery('from:news@list.test'); });
    expect(tagTexts()).toEqual(['from:news@list.test']);
    expect(input().value).toBe('');

    act(() => { useSearchStore.getState().clearSearch(); });
    expect(tagTexts()).toEqual([]);
    expect(input().value).toBe('');
  });
});

describe('subject: and is:starred in the help', () => {
  it('explains each in words, never a raw catalog key', () => {
    render(<SearchBar />);
    fireEvent.click(helpButton());
    const panel = screen.getByRole('dialog', { name: 'Search operators' });
    expect(within(panel).getByRole('button', { name: 'subject:invoice' })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'is:starred' })).toBeTruthy();
    expect(panel.textContent).not.toMatch(/search\.operators\./);
  });
});

describe('the Filters panel', () => {
  afterEach(async () => { await act(async () => { await setLocale('en'); }); });

  it('has a Starred filter beside Has attachments that searches starred mail', async () => {
    render(<SearchBar />);
    fireEvent.click(screen.getByTestId('search-filters-toggle'));
    const starred = screen.getByRole('checkbox', { name: 'Starred' });
    expect(starred.checked).toBe(false);
    fireEvent.click(starred);
    expect(useSearchStore.getState().searchFilters.starred).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'Starred' }).checked).toBe(true);
  });

  it('names the 3 months preset in the app language', async () => {
    await act(async () => { await setLocale('de'); });
    render(<SearchBar />);
    fireEvent.click(screen.getByTestId('search-filters-toggle'));
    expect(screen.queryByText('3 Months')).toBeNull();
    expect(screen.getByText('3 Monate')).toBeTruthy();
  });
});
