// @vitest-environment jsdom
import React, { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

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

describe('phrases past the one line', () => {
  // jsdom lays nothing out: say the line holds more than it shows.
  const height = (px) => vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(px);
  afterEach(() => vi.restoreAllMocks());
  const more = () => screen.queryByRole('button', { name: 'Search phrases' });
  const openSheet = () => {
    fireEvent.click(more());
    return within(screen.getByRole('dialog', { name: 'Search phrases' }));
  };

  it('has no … button while they fit', () => {
    render(<Box first={['invoice', 'march']} />);
    expect(more()).toBeNull();
  });

  it('lists every phrase in a sheet, each with its own remove', () => {
    height(80);
    render(<Box first={['invoice', 'from:ann@acme.test', 'march']} />);
    const sheet = openSheet();
    expect(sheet.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['invoice', 'from:ann@acme.test', 'march']);
    fireEvent.click(sheet.getByRole('button', { name: 'Clear from:ann@acme.test' }));
    expect(chips()).toEqual(['invoice', 'march']);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(sheet.getByRole('button', { name: 'Clear invoice' }));
    fireEvent.click(sheet.getByRole('button', { name: 'Clear march' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the sheet open when what is left fits the line', () => {
    const spy = height(80);
    render(<Box first={['invoice', 'march']} />);
    const sheet = openSheet();
    spy.mockReturnValue(0);
    fireEvent.click(sheet.getByRole('button', { name: 'Clear invoice' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(sheet.getByRole('button', { name: 'Close' }));
    expect(more()).toBeNull();
  });

  it('Clear all removes them all and closes the sheet', () => {
    height(80);
    render(<Box first={['invoice', 'march']} />);
    fireEvent.click(openSheet().getByRole('button', { name: 'Clear all' }));
    expect(chips()).toEqual([]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
