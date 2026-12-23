// @vitest-environment jsdom
// The sender's details hang off the avatar that opened them: no height is guessed, and a fold or a
// rotation, which moves the avatar away, closes them.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { SenderInfoPopover } from '../SenderInfoPopover';

const email = { uid: 1, from: { name: 'Ann', address: 'ann@example.test' }, flags: [] };
const open = (rect, onClose = vi.fn()) => {
  render(<SenderInfoPopover email={email} anchorRect={rect} onClose={onClose} />);
  return { onClose, panel: [...document.querySelectorAll('[tabindex="-1"]')].find((el) => el.className.includes('min-w-[240px]')) };
};
afterEach(cleanup);

it('ends right above an avatar near the bottom', () => {
  window.innerHeight = 678;
  const { panel } = open({ top: 600, bottom: 632, left: 20, right: 52 });
  expect(panel.style.bottom).toBe('86px');
  expect(panel.style.top).toBe('');
});

it('starts right under one with room below', () => {
  window.innerHeight = 678;
  const { panel } = open({ top: 100, bottom: 132, left: 20, right: 52 });
  expect(panel.style.top).toBe('140px');
  expect(panel.style.bottom).toBe('');
});

it('closes when the window changes size', () => {
  const { onClose } = open({ top: 100, bottom: 132, left: 20, right: 52 });
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(onClose).toHaveBeenCalledTimes(1);
});
