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

let answer;
function Box() {
  const [tags, setTags] = useState([]);
  const [draft, setDraft] = useState('');
  const [found, setFound] = useState([]);
  answer = (...words) => act(() => setFound(words.map((w) => ({ key: w, kind: 'term', label: w, tags: [w] }))));
  return <SearchTagInput label="Search" tags={tags} onTagsChange={setTags} draft={draft} onDraftChange={setDraft}
    onSubmit={() => {}} inputRef={useRef(null)} suggestions={found} recent={[]}
    trailing={<button type="button" onClick={() => setDraft('travel')}>Pick a recent search</button>} />;
}
const input = () => screen.getByTestId('mail-search-input');
const type = (text) => fireEvent.change(input(), { target: { value: text } });
const offered = () => screen.queryAllByTestId('search-suggestion').map((n) => n.textContent);

it('lists what the index answers after typing has stopped', () => {
  render(<Box />);
  act(() => input().focus());
  type('inv');
  answer('invoice');
  expect(offered()).toEqual(['invoice']);
});

it('lists them again for a word typed after Escape closed the list', () => {
  render(<Box />);
  act(() => input().focus());
  type('inv');
  answer('invoice');
  fireEvent.keyDown(input(), { key: 'Escape' });
  answer();
  type('ann');
  answer('annual');
  expect(offered()).toEqual(['annual']);
});

it('lists them for the next word once one was picked', () => {
  render(<Box />);
  act(() => input().focus());
  type('inv');
  answer('invoice');
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(input().value).toBe('');
  answer();
  type('ann');
  answer('annual');
  expect(offered()).toEqual(['annual']);
});

it('lists them for a word typed after Escape with nothing found', () => {
  render(<Box />);
  act(() => input().focus());
  type('zzz');
  fireEvent.keyDown(input(), { key: 'Escape' });
  type('ann');
  answer('annual');
  expect(offered()).toEqual(['annual']);
});

// On a phone the field keeps the focus under a sheet (Filters, Recent), and
// React Aria hears it leave but not come back.
it('lists them after a sheet closed over the field', () => {
  render(<Box />);
  act(() => input().focus());
  fireEvent.focusOut(input());
  expect(document.activeElement).toBe(input());
  type('inv');
  answer('invoice');
  expect(offered()).toEqual(['invoice']);
});

it('leaves the results in sight when a recent search fills the field', () => {
  render(<Box />);
  act(() => input().focus());
  fireEvent.focusOut(input());
  fireEvent.click(screen.getByText('Pick a recent search'));
  expect(input().value).toBe('travel');
  answer('travel');
  expect(offered()).toEqual([]);
});
