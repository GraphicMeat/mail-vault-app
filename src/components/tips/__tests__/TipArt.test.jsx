// @vitest-environment jsdom
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TipArt } from '../TipArt';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const src = () => screen.getByTestId('tip-art').getAttribute('src');

it('rests on its first frame after a minute, and the next lesson\'s art moves again', () => {
  const { rerender } = render(<TipArt art="/a.webp" still="/a.png" />);
  act(() => { vi.advanceTimersByTime(59_000); });
  expect(src()).toBe('/a.webp');
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(src()).toBe('/a.png');
  rerender(<TipArt art="/b.webp" still="/b.png" />);
  expect(src()).toBe('/b.webp');
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(src()).toBe('/b.png');
});
