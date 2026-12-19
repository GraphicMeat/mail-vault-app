// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Popover, MenuItem } from '../panels';

globalThis.CSS ??= { escape: (s) => String(s) };
globalThis.CSS.escape ??= (s) => String(s);

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.shell;
  document.documentElement.removeAttribute('data-compact-workspace');
});

const menu = () => (
  <Popover open onClose={() => {}} role="menu" aria-label="More" style={{ left: 120, top: 300 }}>
    <MenuItem onClick={() => {}}>Star</MenuItem>
  </Popover>
);

// On the phone every "…" menu is a sheet with finger-sized rows, never a small box at the tap.
it('opens a menu as a bottom sheet on the phone, open Duo too', () => {
  document.documentElement.dataset.shell = 'mobile';
  render(menu());
  const panel = document.querySelector('.review-panel');
  expect(panel.classList.contains('review-sheet')).toBe(true);
  expect(panel.style.left).toBe('');
});

it('keeps the menu at the pointer on the desktop, however narrow the window', () => {
  document.documentElement.setAttribute('data-compact-workspace', '');
  render(menu());
  const panel = document.querySelector('.review-panel');
  expect(panel.classList.contains('review-sheet')).toBe(false);
  expect(panel.style.left).toBe('120px');
});

it('leaves a panel drawn at its spot (the quick actions wheel) where it is', () => {
  document.documentElement.dataset.shell = 'mobile';
  render(<Popover open onClose={() => {}} role="menu" aria-label="Wheel" sheet={false} style={{ left: 120, top: 300 }}><MenuItem>Star</MenuItem></Popover>);
  expect(document.querySelector('.review-panel').classList.contains('review-sheet')).toBe(false);
});

it('keeps a picker under its field (no menu role) where it is on the phone', () => {
  document.documentElement.dataset.shell = 'mobile';
  render(<Popover open onClose={() => {}} style={{ left: 12, top: 80 }}><button type="button">a@x</button></Popover>);
  expect(document.querySelector('.review-panel').classList.contains('review-sheet')).toBe(false);
});
