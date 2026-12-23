// @vitest-environment jsdom
//
// Settings > Diagnostics > Test Connection: every test leaves a result, also when nothing changed.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const helper = vi.hoisted(() => ({ up: true }));
vi.mock('../../../services/daemonClient', () => ({
  isDaemonAvailable: async () => helper.up,
  getDaemonStatus: async () => ({ version: '1.0.0', data_dir: '/data' }),
  daemonCall: async () => ({}),
}));
vi.mock('../DaemonAlwaysOn', () => ({ DaemonAlwaysOn: () => null }));
vi.mock('../PendingActionsSettings', () => ({ PendingActionsSettings: () => null }));
const { DaemonSettings } = await import('../DaemonSettings');

afterEach(() => { cleanup(); vi.useRealTimers(); });

it('says when it was tested, each time, connected or not', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T10:00:01') });
  render(<DaemonSettings />);
  await screen.findByText('Helper Connected');
  expect(screen.queryByRole('status')).toBeNull(); // the page looked by itself
  fireEvent.click(screen.getByText('Test Connection'));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Helper Connected. Checked at 10:00:01 AM'));
  vi.setSystemTime(new Date('2026-12-23T10:00:05'));
  helper.up = false;
  fireEvent.click(screen.getByText('Test Connection'));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Helper Not Running. Checked at 10:00:05 AM'));
});
