// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

// Fields > Copy fields from: React Aria reports the choice again as the field loses the focus, and
// the first field ticked after it was cleared again.
it('the account picker reports a choice once, not again as it is left', async () => {
  const seen = [];
  // The field names an account shorter than its row does.
  const accounts = options.map((o) => ({ ...o, field: `${o.label}@x.test` }));
  const Field = () => {
    const [value, setValue] = useState('a');
    return <><Combobox ariaLabel="From" value={value} options={accounts} onChange={(next) => { seen.push(next); setValue(next); }} /><textarea /></>;
  };
  const { container } = render(<Field />);
  const input = screen.getByRole('combobox');
  await act(async () => { input.focus(); });
  await act(async () => { container.querySelector('textarea').focus(); });
  expect(seen).toEqual([]);
  await act(async () => { input.focus(); });
  await act(async () => { fireEvent.change(input, { target: { value: 'Be' } }); });
  fireEvent.click(screen.getByRole('option', { name: 'Ben' }));
  await act(async () => { container.querySelector('textarea').focus(); });
  expect(seen).toEqual(['b']);
});

// Auto Tags > From domain: a typed sender was dropped as the field lost focus.
it('takes a typed value that is also in the list', async () => {
  const onChange = vi.fn();
  const { container } = render(<><SearchableChoice label="From" value="" create options={[{ value: 'id-a', label: 'a.test' }]} onChange={onChange} /><textarea /></>);
  const input = container.querySelector('input');
  await act(async () => { input.focus(); });
  await act(async () => { fireEvent.change(input, { target: { value: 'a.test' } }); });
  await act(async () => { container.querySelector('textarea').focus(); });
  expect(onChange).toHaveBeenLastCalledWith('id-a');
});

describe.each(['', 'true'])('a typed value (ARIA_PHONE=%j)', (phone) => {
  it('stays when the field is left', async () => {
    vi.stubEnv('ARIA_PHONE', phone);
    const seen = [];
    function Form() {
      const [value, setValue] = React.useState('');
      return <><SearchableChoice label="From domain" placeholder="From domain" value={value} options={[{ value: 'a.test', label: 'a.test' }]} create
        onChange={(next) => { seen.push(next); setValue(next); }} /><textarea /></>;
    }
    const { container } = render(<Form />);
    const input = container.querySelector('input');
    await act(async () => { input.focus(); });
    await act(async () => { fireEvent.change(input, { target: { value: 'airline.test' } }); });
    await act(async () => { container.querySelector('textarea').focus(); });
    expect(seen).toEqual(['airline.test']);
    expect(input.value).toBe('airline.test');
    // Leaving it again keeps it; emptying it clears it.
    await act(async () => { input.focus(); });
    await act(async () => { container.querySelector('textarea').focus(); });
    expect(seen).toEqual(['airline.test']);
    await act(async () => { input.focus(); });
    await act(async () => { fireEvent.change(input, { target: { value: '' } }); });
    await act(async () => { container.querySelector('textarea').focus(); });
    expect([seen.at(-1), input.value]).toEqual(['', '']);
    vi.unstubAllEnvs();
  });
});

// A tag picker clicked before the daemon's tags arrived ignored the click and stayed shut.
it('opened before its choices arrive, it shows them when they do', async () => {
  vi.stubEnv('ARIA_PHONE', '');
  const picker = (choices) => <SearchableChoice label="Tag" value="" options={choices} onChange={() => {}} />;
  const { rerender } = render(picker([]));
  act(() => screen.getByRole('combobox').focus());
  await settle();
  expect(screen.queryAllByRole('option')).toHaveLength(0);
  rerender(picker(options));
  await settle();
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Ana', 'Ben']);
});
