// @vitest-environment jsdom
// As a phone's sheet the picker had no way out but the scrim: its title row carries a Close there.
import { readFileSync } from 'node:fs';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SnoozePicker } from '../SnoozePicker';

afterEach(cleanup);

it('closes by its own button, drawn only where the picker is a sheet', () => {
  const onClose = vi.fn();
  render(<SnoozePicker keys={['a']} onClose={onClose} />);
  const close = screen.getByRole('button', { name: 'Close', hidden: true });
  expect(close.className).toContain('sheet-close');
  fireEvent.click(close);
  expect(onClose).toHaveBeenCalledTimes(1);
  const css = readFileSync('src/ui/aria/screens.css', 'utf8');
  expect(css).toMatch(/\.sheet-close \{\s*display: none;/);
  expect(css).toMatch(/\.review-sheet[^}]*\{[\s\S]*?& \.sheet-close \{[^}]*display: grid;/);
});
