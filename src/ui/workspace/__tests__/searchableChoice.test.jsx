// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);
const { SearchableChoice } = await import('../controls');
const { Combobox } = await import('../screens');

beforeEach(() => vi.stubEnv('ARIA_PHONE', 'true'));
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

const options = [{ value: 'a', label: 'Ana' }, { value: 'b', label: 'Ben' }];
const settle = () => act(() => new Promise((done) => setTimeout(done, 250)));

// On an iPhone a tapped choice takes the focus and React Aria gives it back: a field that opens
// its list on focus put the list straight back over the form.
it.each([
  ['the account picker', ({ value, onChange }) => <Combobox ariaLabel="From" value={value} onChange={onChange} options={options} />],
  ['a searchable choice', ({ value, onChange }) => <SearchableChoice label="From" value={value} onChange={onChange} options={options} />],
])('%s closes its list once a choice is tapped, and opens it again when the field is', async (_, Picker) => {
  const Field = () => {
    const [value, setValue] = useState('a');
    return <Picker value={value} onChange={setValue} />;
  };
  render(<Field />);
  const input = screen.getByRole('combobox');
  act(() => input.focus());
  await settle();
  const ben = screen.getByRole('option', { name: 'Ben' });
  for (const type of ['pointerDown', 'pointerUp']) fireEvent[type](ben, { pointerType: 'touch', pointerId: 1, button: 0 });
  fireEvent.click(ben);
  act(() => input.blur());
  act(() => input.focus());
  await settle();
  expect(input.value).toBe('Ben');
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.click(input);
  await settle();
  expect(screen.queryByRole('listbox')).not.toBeNull();
});
