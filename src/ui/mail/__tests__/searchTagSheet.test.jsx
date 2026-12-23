// @vitest-environment jsdom
//
// The Tags sheet of the search box, desktop and phone: a tag can be made in it, empty or not.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SearchShortcuts } from '../SearchTools.jsx';

afterEach(cleanup);
const sheet = (props) => {
  render(<SearchShortcuts draft="" tags={[]} setDraft={() => {}} searchHistory={[]} searchFilters={{}} inputRef={{ current: null }}
    labels={[]} handleTagsChange={() => {}} {...props} />);
  fireEvent.click(screen.getByTestId('search-tags-button'));
};

it('makes a tag from the empty sheet and clears the box', async () => {
  const onCreateTag = vi.fn().mockResolvedValue({ id: 't1' });
  sheet({ onCreateTag });
  expect(screen.getByText('No tags yet')).toBeTruthy();
  const name = screen.getByLabelText('New tag name');
  expect(screen.getByText('Create tag').closest('button').disabled).toBe(true);
  fireEvent.change(name, { target: { value: '  Bills ' } });
  fireEvent.click(screen.getByText('Create tag'));
  await waitFor(() => expect(name.value).toBe(''));
  expect(onCreateTag).toHaveBeenCalledWith('Bills');
});

it('keeps the name and says so when the tag was not made', async () => {
  sheet({ onCreateTag: vi.fn().mockRejectedValue(new Error('daemon')) });
  fireEvent.change(screen.getByLabelText('New tag name'), { target: { value: 'Bills' } });
  fireEvent.click(screen.getByText('Create tag'));
  expect((await screen.findByRole('alert')).textContent).toBe('Could not create this tag. Try again.');
  expect(screen.getByLabelText('New tag name').value).toBe('Bills');
});
