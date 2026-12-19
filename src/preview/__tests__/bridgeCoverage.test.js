import { describe, expect, it, vi } from 'vitest';
import desktop from '../../../src-daemon/methods.json';
import engine from '../../../src-mobile-engine/methods.json';
import { DESKTOP_ONLY, MISSING, PHONE, engineMethod, phonePath } from '../transport';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), DaemonError: Error }));

// Every desktop daemon method has a decided phone path: answered by the engine (PHONE), none by
// design (DESKTOP_ONLY), or not yet (MISSING, the backlog). A method added to the daemon fails here
// until it is placed; a phone mapping fails here when its engine method does not exist.
const names = desktop.map(r => r.name);

describe('the phone bridge covers the desktop daemon', () => {
  it('places every desktop method', () => {
    expect(names.filter(m => phonePath(m) === null)).toEqual([]);
  });

  it('maps only desktop methods, each to an engine method that exists', () => {
    expect(Object.keys(PHONE).filter(m => !names.includes(m))).toEqual([]);
    const targets = Object.keys(PHONE).map(m => engineMethod(m)).filter(Boolean);
    expect(targets.filter(t => !engine.includes(t))).toEqual([]);
  });

  it('lists each missing method once, as a desktop method with no other path', () => {
    expect(new Set(MISSING).size).toBe(MISSING.length);
    expect(MISSING.filter(m => !names.includes(m))).toEqual([]);
    expect(MISSING.filter(m => Object.hasOwn(PHONE, m) || DESKTOP_ONLY.some(re => re.test(m)))).toEqual([]);
  });

  it('has no backlog left: every desktop method the phone reaches has its path', () => {
    expect(MISSING).toEqual([]);
  });
});
