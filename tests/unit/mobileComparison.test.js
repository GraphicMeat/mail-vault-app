import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mobileComparison } from '../../prototypes/desktop/mobileComparison.js';

// The nightly UI report stopped on it hours after a setting had been removed.
it('compares the phone only on settings the catalog still has', () => {
  const ids = new Set(readFileSync('prototypes/desktop/audit/Settings.csv', 'utf8').split('\n').map((line) => line.split(',')[0]));
  expect(Object.keys(mobileComparison).filter((id) => !ids.has(id))).toEqual([]);
});
