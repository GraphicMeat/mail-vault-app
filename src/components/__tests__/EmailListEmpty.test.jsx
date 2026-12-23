// @vitest-environment jsdom
// An empty list says what emptied it. An open view runs through the search
// rows, so the Unread filter over one said "No results found. Try different
// keywords" to somebody who had searched for nothing.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const { EmailListEmpty } = await import('../EmailListEmpty');
const { useSearchStore } = await import('../../stores/searchStore');
const { useViewStore } = await import('../../stores/viewStore');

const toggleUnreadOnly = vi.fn();
const onClearSearch = vi.fn();
const draw = (props) => render(<EmailListEmpty {...{ unreadOnly: false, toggleUnreadOnly, searchActive: false, onClearSearch, viewMode: 'all', loadedCount: 0, ...props }} />);

beforeEach(() => { vi.clearAllMocks(); useSearchStore.setState({ searchQuery: '', searchResults: [], isSearching: false }); useViewStore.setState({ activeViewId: null }); });
afterEach(cleanup);

it('a view with no unread mail says so and clears the filter', () => {
  useViewStore.setState({ activeViewId: 'v1' });
  draw({ unreadOnly: true, searchActive: true });
  expect(screen.getByText('No unread mail')).toBeTruthy();
  expect(screen.queryByText('No results found')).toBeNull();
  fireEvent.click(screen.getByText('Clear filter'));
  expect(toggleUnreadOnly).toHaveBeenCalled();
});

it('a view that holds nothing does not blame a search', () => {
  useViewStore.setState({ activeViewId: 'v1' });
  draw({ searchActive: true });
  expect(screen.getByText('No mail from this view yet')).toBeTruthy();
  expect(screen.queryByText('Clear search')).toBeNull();
});

it('a search that found only read mail blames the filter, one that found nothing the words', () => {
  useSearchStore.setState({ searchQuery: 'invoice', searchResults: [{ uid: 1 }] });
  draw({ unreadOnly: true, searchActive: true });
  expect(screen.getByText('No unread mail')).toBeTruthy();
  cleanup();
  useSearchStore.setState({ searchResults: [] });
  draw({ unreadOnly: true, searchActive: true });
  expect(screen.getByText('No results found')).toBeTruthy();
  fireEvent.click(screen.getByText('Clear search'));
  expect(onClearSearch).toHaveBeenCalled();
});

it('a search still running says so, not that it found nothing', () => {
  useSearchStore.setState({ searchQuery: 'invoice', isSearching: true });
  draw({ searchActive: true });
  expect(screen.getByRole('status').textContent).toContain('Searching');
  expect(screen.queryByText('No results found')).toBeNull();
  fireEvent.click(screen.getByText('Clear search'));
  expect(onClearSearch).toHaveBeenCalled();
});
