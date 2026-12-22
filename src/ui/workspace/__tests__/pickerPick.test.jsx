// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

// jsdom has no CSS.escape; React Aria's collections ask for it.
globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

vi.mock('../../../hooks/usePrivacy', () => ({ usePrivateAttr: () => (value) => value }));
const { Combobox } = await import('../screens.jsx');

afterEach(cleanup);

const options = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];
function Picker() {
  const [value, setValue] = useState(null);
  return <Combobox ariaLabel="Account" testId="picker" options={options} value={value} onChange={setValue} />;
}

const settle = () => act(() => new Promise((done) => setTimeout(done, 300)));
const expanded = () => screen.getByTestId('picker').getAttribute('aria-expanded');

it('stays closed when the box it never left is handed focus again after a pick', async () => {
  render(<Picker />);
  const input = screen.getByTestId('picker');
  act(() => input.focus());
  await settle();
  expect(expanded()).toBe('true');
  const option = screen.getByRole('option', { name: 'Beta' });
  await act(async () => {
    fireEvent.pointerDown(option, { button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
    fireEvent.click(option);
  });
  expect(expanded()).toBe('false');
  // In a browser React Aria returns its virtual focus with a second focus event.
  fireEvent.focus(input);
  await settle();
  expect(input.value).toBe('Beta');
  expect(expanded()).toBe('false');
});
