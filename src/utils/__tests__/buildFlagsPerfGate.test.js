// The subscribe screen stands in front of every store build. The perf-gate build, which never ships,
// must open without it: the store screenshot script stopped there.
import { afterEach, expect, it, vi } from 'vitest';
import { storeLocks, storeSells } from '../buildFlags';

afterEach(() => vi.unstubAllEnvs());

it('locks a phone build, and opens the perf-gate one', () => {
  vi.stubEnv('ARIA_PHONE', true);
  vi.stubEnv('MV_PERF_GATE', '0');
  expect(storeLocks()).toBe(true);
  vi.stubEnv('MV_PERF_GATE', '1');
  expect(storeSells()).toBe(true);
  expect(storeLocks()).toBe(false);
});
