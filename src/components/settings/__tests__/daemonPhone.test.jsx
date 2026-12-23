// @vitest-environment jsdom
// The phone runs its engine in the app: it has no background helper, so its page must not report
// one as "Not Running" or offer to test a connection that can never succeed.
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const isDaemonAvailable = vi.hoisted(() => vi.fn(async () => false));
vi.mock('../../../services/daemonClient', () => ({ isDaemonAvailable, getDaemonStatus: vi.fn(), daemonCall: vi.fn(async () => []) }));
vi.mock('../PendingActionsSettings', () => ({ PendingActionsSettings: () => null }));
vi.mock('../DaemonAlwaysOn', () => ({ DaemonAlwaysOn: () => null }));
import { DaemonSettings } from '../DaemonSettings';

afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

it('reports no missing helper on the phone', async () => {
  vi.stubEnv('ARIA_PHONE', true);
  render(<DaemonSettings />);
  await new Promise(resolve => setTimeout(resolve));
  expect(screen.queryByText('Helper Not Running')).toBeNull();
  expect(screen.queryByText('Test Connection')).toBeNull();
  expect(screen.getByText('Unfinished server actions')).toBeTruthy();
});

it('still reports it on the desktop', async () => {
  render(<DaemonSettings />);
  expect(await screen.findByText('Helper Not Running')).toBeTruthy();
});
