import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createManualRefreshThrottle } from '../manualRefreshThrottle';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

// The refresh button turns for as long as the refresh runs (every account on a unified view),
// not a fixed flash: a long sync looked like a tap that did nothing.
it('spins until the refresh has finished', async () => {
  let finish;
  const spins = [];
  const refresh = createManualRefreshThrottle(() => new Promise(r => { finish = r; }), s => spins.push(s));
  refresh();
  expect(spins).toEqual([true]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(spins.at(-1)).toBe(true);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(spins.at(-1)).toBe(false);
});

it('keeps spinning through a second tap during a long refresh', async () => {
  const spins = [];
  const refresh = createManualRefreshThrottle(() => new Promise(() => {}), s => spins.push(s));
  refresh();
  await vi.advanceTimersByTimeAsync(100);
  refresh();
  await vi.advanceTimersByTimeAsync(5000);
  expect(spins.at(-1)).toBe(true);
});

it('keeps a short refresh visible for a moment', async () => {
  const spins = [];
  const refresh = createManualRefreshThrottle(async () => {}, s => spins.push(s));
  refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(spins.at(-1)).toBe(true);
  await vi.advanceTimersByTimeAsync(600);
  expect(spins.at(-1)).toBe(false);
});
