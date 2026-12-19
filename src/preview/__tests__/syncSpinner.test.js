// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { useMailStore } from '../../stores/mailStore';
import { syncSpinner } from '../workspace';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), listen: vi.fn(), takeNotificationTap: vi.fn(), DaemonError: Error }));

// The engine queues a refresh and answers at once; the fetch is reported as mobile.sync.state.
it('turns while the engine reports any account syncing, and while a tap runs', () => {
  const engine = create(() => ({ syncState: {} }));
  const tap = syncSpinner(engine);
  const spinning = () => useMailStore.getState().manualRefreshSpinning;

  engine.setState({ syncState: { a: { state: 'syncing' }, b: { state: 'idle' } } });
  expect(spinning()).toBe(true);
  engine.setState({ syncState: { a: { state: 'idle' }, b: { state: 'idle' } } });
  expect(spinning()).toBe(false);

  tap(true);
  expect(spinning()).toBe(true);
  engine.setState({ syncState: { a: { state: 'syncing' } } });
  tap(false);
  expect(spinning()).toBe(true);
  engine.setState({ syncState: { a: { state: 'error' } } });
  expect(spinning()).toBe(false);
});
