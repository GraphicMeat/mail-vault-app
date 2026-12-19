// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { RefreshIcon } from '../RefreshIcon';

afterEach(cleanup);

// A fetch that ends mid-turn lets the icon finish that turn, never stopping it at an angle.
it('keeps turning after the fetch ends until the turn it is in completes', () => {
  const { container, rerender } = render(<RefreshIcon spinning />);
  const svg = () => container.querySelector('svg');
  expect(svg().classList.contains('animate-spin')).toBe(true);
  rerender(<RefreshIcon spinning={false} />);
  expect(svg().classList.contains('animate-spin')).toBe(true);
  fireEvent.animationIteration(svg());
  expect(svg().classList.contains('animate-spin')).toBe(false);
});

it('never turns when no fetch ran', () => {
  const { container } = render(<RefreshIcon spinning={false} size={16} className="text-mail-text-muted" />);
  expect(container.querySelector('svg').getAttribute('class')).toContain('text-mail-text-muted');
  expect(container.querySelector('svg').classList.contains('animate-spin')).toBe(false);
});
