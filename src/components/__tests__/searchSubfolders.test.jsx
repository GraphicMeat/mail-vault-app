// @vitest-environment jsdom
//
// "It's especially important in the archive – the structure tells us exactly
// where something was filed, which lets us narrow down search much more
// effectively." — bson73, discussion #1.
//
// One folder is too narrow to find a filed message; all 59 is too wide to read.
// The scope the hierarchy exists to give you is the branch.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, fireEvent, cleanup } from '@testing-library/react';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});
vi.mock('framer-motion', () => ({
  useIsPresent: () => true,
  AnimatePresence: ({ children }) => children,
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, ...props }, ref) =>
      React.createElement('div', { ...props, ref }, children)),
  }),
}));

const box = (path) => ({ path, name: path.split('.').pop(), delimiter: '.', noselect: false, children: [] });
const MAILBOXES = [box('INBOX'), box('Kunden'), box('Kunden.Company XY'), box('Kunden-Alt')];

let searchState;
let setFilters;
vi.mock('../../stores/searchStore', () => ({
  useSearchStore: Object.assign((selector) => selector(searchState), { getState: () => searchState }),
}));
vi.mock('../../stores/accountStore', () => ({
  useAccountStore: (selector) => selector({ mailboxes: MAILBOXES, activeMailbox: 'INBOX' }),
}));

import { SearchBar } from '../SearchBar';
import '../../services/workflows/bindStoreActions';

const scopeSelect = () => document.querySelector('[data-testid="search-folder-scope"]');
const subBox = () => document.querySelector('[data-testid="search-include-subfolders"]');

const open = () => {
  const view = render(<SearchBar />);
  const filterBtn = document.querySelector('[data-testid="search-filters-toggle"]');
  if (filterBtn) fireEvent.click(filterBtn);
  return view;
};

beforeEach(() => {
  setFilters = vi.fn();
  searchState = {
    searchQuery: 'Rechnung', searchActive: true, isSearching: false, searchProgress: null,
    searchResults: [],
    searchFilters: { location: 'all', folder: 'Kunden', sender: '', dateFrom: null, dateTo: null, hasAttachments: false },
    setSearchQuery: vi.fn(), setSearchFilters: setFilters,
    performSearch: vi.fn(), clearSearch: vi.fn(),
  };
});
afterEach(cleanup);

describe('searching a folder and everything under it', () => {
  it('scopes the search to the branch when the box is ticked', () => {
    open();
    fireEvent.click(subBox());
    expect(setFilters).toHaveBeenCalledWith({ folder: 'sub:Kunden' });
  });

  it('keeps showing the folder you picked while the branch is included', () => {
    searchState.searchFilters = { ...searchState.searchFilters, folder: 'sub:Kunden' };
    open();
    expect(scopeSelect().value).toBe('Kunden');
    expect(subBox().checked).toBe(true);
  });

  it('goes back to the folder alone when the box is cleared', () => {
    searchState.searchFilters = { ...searchState.searchFilters, folder: 'sub:Kunden' };
    open();
    fireEvent.click(subBox());
    expect(setFilters).toHaveBeenCalledWith({ folder: 'Kunden' });
  });

  it('carries the branch across a change of folder', () => {
    searchState.searchFilters = { ...searchState.searchFilters, folder: 'sub:Kunden' };
    open();
    fireEvent.change(scopeSelect(), { target: { value: 'Kunden.Company XY' } });
    expect(setFilters).toHaveBeenCalledWith({ folder: 'sub:Kunden.Company XY' });
  });

  it('offers nothing to include when the search is already every folder', () => {
    searchState.searchFilters = { ...searchState.searchFilters, folder: 'all' };
    open();
    expect(subBox()).toBe(null);
  });

  // A control that can only be ticked into a no-op is noise. INBOX is now
  // never a branch root (mailboxTree: Apple Mail does not recurse it either),
  // so on the folder most readers search from the box could never do anything.
  it('is not offered for a folder with nothing under it', () => {
    searchState.searchFilters = { ...searchState.searchFilters, folder: 'INBOX' };
    open();
    expect(subBox()).toBe(null);
  });

  it('is not offered for the current folder when that folder is INBOX', () => {
    searchState.searchFilters = { ...searchState.searchFilters, folder: 'current' };
    open();
    expect(subBox()).toBe(null);
  });

  it('is offered for a folder that has folders under it', () => {
    open();
    expect(subBox()).not.toBe(null);
  });

  it('says the branch was searched, so the count is not read as one folder', () => {
    searchState.searchFilters = { ...searchState.searchFilters, folder: 'sub:Kunden' };
    searchState.searchResults = [{ uid: 1, source: 'local' }];
    open();
    const summary = document.body.textContent;
    expect(summary).toContain('Kunden');
    expect(summary.toLowerCase()).toContain('subfolder');
  });
});

describe('the result summary', () => {
  afterEach(async () => { const { setLocale } = await import('../../i18n/index.js'); await setLocale('en'); });

  it('says how many of the results are shown in the reader\'s language', async () => {
    const { setLocale } = await import('../../i18n/index.js');
    await setLocale('de');
    searchState.searchResults = [{ uid: 1, source: 'local' }, { uid: 2, source: 'local' }];
    render(<SearchBar shown={1} />);
    expect(document.querySelector('[data-testid="search-summary"]').textContent).toContain('1 von 2 Treffern angezeigt');
  });
});

describe('the classic filter panel', () => {
  it('re-runs the active search when a filter changes', async () => {
    vi.useFakeTimers();
    try {
      open();
      fireEvent.click(subBox());
      vi.runAllTimers();
      expect(searchState.performSearch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes again from the filter button', () => {
    open();
    expect(scopeSelect()).not.toBe(null);
    fireEvent.click(document.querySelector('[data-testid="search-filters-toggle"]'));
    expect(scopeSelect()).toBe(null);
  });
});

describe('what the offline index could not answer', () => {
  const capped = () => document.querySelector('[data-testid="search-index-capped"]');
  const building = () => document.querySelector('[data-testid="search-index-building"]');

  it('says only the newest rows are shown when the index capped them', () => {
    searchState.searchIndexCoverage = { indexed: 900, total: 900, complete: true, matched: 1234, shown: 500 };
    open();
    expect(capped().textContent).toContain('500');
    expect(capped().textContent).toContain('1234');
    expect(building()).toBe(null);
  });

  it('says nothing when every match is shown', () => {
    searchState.searchIndexCoverage = { indexed: 900, total: 900, complete: true, matched: 12, shown: 12 };
    open();
    expect(capped()).toBe(null);
  });

  it('says how far the index is built while it is still catching up', () => {
    searchState.searchIndexCoverage = { indexed: 45, total: 100, complete: false, matched: 3, shown: 3 };
    open();
    expect(building().textContent).toContain('45%');
  });
});
