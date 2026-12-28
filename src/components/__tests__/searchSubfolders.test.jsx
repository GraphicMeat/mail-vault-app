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
import { act, render, fireEvent, cleanup } from '@testing-library/react';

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
const oneAccount = { mailboxes: MAILBOXES, activeMailbox: 'INBOX' };
let accountState;
vi.mock('../../stores/accountStore', () => ({
  useAccountStore: (selector) => selector(accountState),
}));

import { SearchBar } from '../SearchBar';
import '../../services/workflows/bindStoreActions';

const scopeSelect = () => document.querySelector('[data-testid="search-folder-scope"]');
const folders = () => [...document.querySelectorAll('.search-folder-field [role="option"]')].map(o => o.textContent);
const subBox = () => document.querySelector('[data-testid="search-include-subfolders"]');

const open = () => {
  const view = render(<SearchBar />);
  const filterBtn = document.querySelector('[data-testid="search-filters-toggle"]');
  if (filterBtn) fireEvent.click(filterBtn);
  return view;
};

beforeEach(() => {
  accountState = oneAccount;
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
    expect(scopeSelect().placeholder).toBe('Kunden');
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
    fireEvent.focus(scopeSelect());
    fireEvent.change(scopeSelect(), { target: { value: 'company' } });
    fireEvent.keyDown(scopeSelect(), { key: 'Enter' });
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

describe('picking the folder', () => {
  it('lists every folder on a visit, and the matching ones once something is typed', () => {
    open();
    expect(folders()).toEqual([]);
    fireEvent.focus(scopeSelect());
    expect(folders()).toEqual(['Current folder (INBOX)', 'All folders', 'Kunden', 'Kunden.Company XY', 'Kunden-Alt']);
    fireEvent.change(scopeSelect(), { target: { value: 'KUNDEN-' } });
    expect(folders()).toEqual(['Kunden-Alt']);
  });

  it('lists the folders of every account in All inboxes, before one was opened', () => {
    accountState = {
      accounts: [{ id: 'a' }, { id: 'b' }], activeAccountId: 'a', activeMailbox: 'UNIFIED', mailboxes: [],
      unifiedInbox: true, unifiedGroup: null, unifiedFolder: 'INBOX',
      accountMailboxes: { a: MAILBOXES, b: [box('INBOX'), box('Bills')] },
    };
    open();
    fireEvent.focus(scopeSelect());
    expect(folders()).toEqual(['Current folder (Inbox)', 'All folders', 'Sent', 'Drafts', 'Trash', 'Junk', 'Archive',
      'Bills', 'Kunden', 'Kunden-Alt', 'Kunden.Company XY']);
    // The branch box asks the account that has the folder.
    expect(subBox()).not.toBe(null);
  });

  it('searches the folder that is clicked, and its field is ready for another', () => {
    open();
    fireEvent.focus(scopeSelect());
    fireEvent.change(scopeSelect(), { target: { value: 'alt' } });
    fireEvent.click(document.querySelector('.search-folder-field [role="option"]'));
    expect(setFilters).toHaveBeenCalledWith({ folder: 'Kunden-Alt' });
    expect(scopeSelect().value).toBe('');
    expect(folders()).toEqual([]);
  });

  it('says when no folder matches, and leaving the field keeps the folder picked before', () => {
    open();
    fireEvent.focus(scopeSelect());
    fireEvent.change(scopeSelect(), { target: { value: 'zzz' } });
    expect(document.querySelector('.search-folder-field [role="status"]').textContent).toBe('No matches');
    fireEvent.keyDown(scopeSelect(), { key: 'Enter' });
    fireEvent.blur(scopeSelect());
    expect(setFilters).not.toHaveBeenCalled();
    expect(scopeSelect().value).toBe('');
    expect(scopeSelect().placeholder).toBe('Kunden');
  });
});

it('moves the folder field to the top of the sheet, again when the keyboard takes its room', () => {
  let resized;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { this.callback = callback; }
    observe(node) { if (node.matches('.desk-sheet-body')) resized = this.callback; }
    disconnect() {}
  });
  open();
  const sheet = document.querySelector('.desk-sheet-body');
  const field = document.querySelector('.search-folder-field');
  field.getBoundingClientRect = () => ({ top: 130 - sheet.scrollTop });
  sheet.getBoundingClientRect = () => ({ top: 50 });
  fireEvent.focus(scopeSelect());
  expect(sheet.scrollTop).toBe(80);
  sheet.scrollTop = 0; // all that fitted before the keyboard came
  resized();
  expect(sheet.scrollTop).toBe(80);
  vi.unstubAllGlobals();
});

describe('the folder field on a phone', () => {
  beforeEach(() => { document.documentElement.dataset.shell = 'mobile'; });
  afterEach(() => { delete document.documentElement.dataset.shell; });
  // A tap: the browser focuses the field between the press and the click.
  const tap = () => {
    fireEvent.pointerDown(scopeSelect());
    if (document.activeElement !== scopeSelect()) act(() => scopeSelect().focus());
    fireEvent.click(scopeSelect());
  };

  it('lists the folders without the keyboard, which a second tap brings', () => {
    open();
    tap();
    expect(folders()).toContain('Kunden-Alt');
    expect(scopeSelect().readOnly).toBe(true);
    tap();
    expect(scopeSelect().readOnly).toBe(false);
    expect(document.activeElement).toBe(scopeSelect());
    expect(folders()).toContain('Kunden-Alt');
  });

  it('is done after a pick: the next tap lists again, without the keyboard', () => {
    open();
    tap();
    tap();
    fireEvent.click(document.querySelector('.search-folder-field [role="option"]'));
    expect(document.activeElement).not.toBe(scopeSelect());
    expect(folders()).toEqual([]);
    tap();
    expect(folders()).toContain('Kunden-Alt');
    expect(scopeSelect().readOnly).toBe(true);
  });

  it('takes what a connected keyboard types', () => {
    open();
    tap();
    fireEvent.keyDown(scopeSelect(), { key: 'a' });
    expect(scopeSelect().readOnly).toBe(false);
  });
});

describe('Clear all filters', () => {
  const clear = () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Clear all filters');
  const none = { location: 'all', folder: 'all', sender: '', dateFrom: null, dateTo: null, hasAttachments: false, starred: false };

  it('is quiet while nothing is set', () => {
    searchState.searchFilters = none;
    open();
    expect(clear().className).not.toContain('text-mail-danger');
  });

  it.each([{ location: 'server' }, { folder: 'Kunden' }, { sender: 'ann' }, { dateFrom: '2026-01-01' }, { dateTo: '2026-01-01' },
    { hasAttachments: true }, { starred: true }])('turns red with %o', (set) => {
    searchState.searchFilters = { ...none, ...set };
    open();
    expect(clear().className).toContain('text-mail-danger');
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
