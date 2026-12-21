// @vitest-environment jsdom
import React, { useRef, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

// jsdom has no CSS.escape; React Aria's collections ask for it.
globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

vi.mock('../../../components/ui/primitives.js', async (original) => ({
  ...(await original()),
  SearchControls: (await import('../Search')).SearchControls,
}));
const { SearchTagInput } = await import('../../../components/SearchTagInput.jsx');

afterEach(cleanup);

let search;
function Box({ first }) {
  const [tags, setTags] = useState(first);
  const [draft, setDraft] = useState('');
  const inputRef = useRef(null);
  search = setTags;
  return <SearchTagInput label="Search" tags={tags} onTagsChange={setTags} draft={draft} onDraftChange={setDraft}
    onSubmit={() => {}} inputRef={inputRef} suggestions={[]} recent={[]} />;
}
const chips = () => screen.queryAllByTestId('search-tag-text').map((node) => node.textContent);

it('keeps the box when a removed chip moves the ones after it', () => {
  render(<Box first={['invoice', 'march', 'acme']} />);
  fireEvent.click(screen.getAllByTestId('search-tag-remove')[0]);
  expect(chips()).toEqual(['march', 'acme']);
  fireEvent.click(screen.getAllByTestId('search-tag-remove')[1]);
  expect(chips()).toEqual(['march']);
});

it('keeps the box when the next search has one of the words at another place', () => {
  render(<Box first={['body', 'of', 'luke', 'message', '38']} />);
  act(() => search(['Luke', 'message', '38']));
  expect(chips()).toEqual(['Luke', 'message', '38']);
});
