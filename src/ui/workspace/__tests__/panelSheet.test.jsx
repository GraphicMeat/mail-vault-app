// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

// jsdom has no CSS.escape; React Aria's modal asks for it.
globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

vi.mock('../useNarrow', () => ({ useNarrow: () => true, useFoldSplit: () => false }));
import { PanelSheet } from '../ResponsiveNavigation';

// The dialog refocuses half a second after it opens: unmounted, it does not reach for a page that is gone.
afterEach(cleanup);

// A panel's own buttons (a picker's OK) come with it into the phone's sheet.
it('gives the sheet the panel confirm button', () => {
  const onConfirm = vi.fn();
  render(<PanelSheet title="Pick" panel={<div />} onClose={() => {}} confirm="OK" onConfirm={onConfirm}><p>body</p></PanelSheet>);
  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  expect(onConfirm).toHaveBeenCalledTimes(1);
});
