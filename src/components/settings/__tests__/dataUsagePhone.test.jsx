// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({ getTransferStats: vi.fn() }));
vi.mock('../../../services/api', () => api);
vi.mock('../../../services/accountPolicy', () => ({ useAccountPolicy: () => ({ fetch: null, transfer: { gmail: false } }) }));
const { default: DataUsageSettings } = await import('../DataUsageSettings');
const { useMailStore } = await import('../../../stores/mailStore');

const zero = { down: 0, up: 0 };
const stats = (over) => ({ today: { down: 2048, up: 0 }, week: zero, month: zero, year: zero, measured: true, paused: false, ...over });
beforeEach(() => {
  vi.stubEnv('ARIA_PHONE', 'true');
  useMailStore.setState({ accounts: [{ id: 'a', email: 'a@x.test' }, { id: 'b', email: 'b@x.test' }] });
  api.getTransferStats.mockResolvedValue({ accounts: { a: stats({ paused: true }), b: stats({ measured: false }) } });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

// The phone has no pointer and no backups; its engine counts IMAP only, and pauses offline downloads.
it('says what the phone counts, pauses and stops, and offers no hover', async () => {
  await act(async () => { render(<DataUsageSettings />); });
  expect(screen.queryByText('Show usage on hover')).toBeNull();
  expect(screen.getAllByText('Downloaded')).toHaveLength(1);
  expect(screen.getAllByText('Usage is unavailable. Your limits are still saved.')).toHaveLength(1);
  expect(screen.getAllByText(/^Offline downloads are paused until .+ your time\.$/)).toHaveLength(1);
  expect(screen.getAllByTestId('pause-background-hint')[0]).toHaveTextContent('Offline downloads stop here for the day');
});
