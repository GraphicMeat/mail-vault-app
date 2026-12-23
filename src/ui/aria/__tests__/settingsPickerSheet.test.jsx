// @vitest-environment jsdom
// The accounts picker of a settings page is the phone's one bottom sheet: dragged down, it closes.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

// jsdom has no CSS.escape; React Aria's modal asks for it.
globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

const drag = vi.hoisted(() => vi.fn());
vi.mock('../../../mobile/gestures/useSheetDrag.js', () => ({ useSheetDrag: drag }));
const { FeaturePicker } = await import('../SettingsPickers');
const root = document.documentElement;
beforeEach(() => { root.dataset.controls = 'aria'; root.dataset.fold = 'closed'; });
afterEach(() => { cleanup(); delete root.dataset.controls; delete root.dataset.fold; });

it('opens in the shared sheet, whose header closes it when dragged down', async () => {
  const pick = vi.fn();
  render(<FeaturePicker label="luke" onSelect={pick}>{(select) => <button onClick={() => select('a2')}>vader</button>}</FeaturePicker>);
  fireEvent.click(screen.getByRole('button', { name: 'luke' }));
  const sheet = (await screen.findByRole('dialog')).closest('.filter-sheet');
  expect(sheet.dataset.foldSlot).toBe('sheet');
  expect(sheet.querySelector('header').hasAttribute('data-mv-sheet-handle')).toBe(true);
  const [, options] = drag.mock.lastCall;
  expect(options.kind).toBe('sheet');
  React.act(() => options.onClose());
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBe(null));
  fireEvent.click(screen.getByRole('button', { name: 'luke' }));
  fireEvent.click(await screen.findByText('vader'));
  expect(pick).toHaveBeenCalledWith('a2');
});
