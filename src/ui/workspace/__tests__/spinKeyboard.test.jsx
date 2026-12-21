// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

// React Aria picks the keyboard by platform when it loads: on an iPhone a number field that could
// go below zero gets the letters. Hours and minutes are digits only.
vi.hoisted(() => {
  Object.defineProperty(window.navigator, 'platform', { configurable: true, value: 'iPhone' });
});
import { Spin } from '../screens';

afterEach(cleanup);

it('asks the iPhone for the number keyboard', () => {
  render(<Spin value={0} label="Hours" testId="hours" onStep={() => {}} onType={() => {}} />);
  expect(screen.getByTestId('hours').inputMode).toBe('numeric');
});

it('still steps down from 00: a minute less than 1 h 00 is 0 h 59', () => {
  const onStep = vi.fn();
  render(<Spin value={0} label="Minutes" testId="minutes" onStep={onStep} onType={() => {}} />);
  fireEvent.keyDown(screen.getByTestId('minutes'), { key: 'ArrowDown' });
  expect(onStep).toHaveBeenCalledWith(-1);
});
