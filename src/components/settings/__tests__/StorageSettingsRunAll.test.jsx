// @vitest-environment jsdom
// Run All Now deletes mail on the server: it says how many first.
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../../../services/workflows/bindStoreActions';

const { api, db } = vi.hoisted(() => ({ api: { run: vi.fn(), preview: vi.fn() }, db: { getStorageUsage: async () => null, getVaultOrphanStats: async () => null, getCachedMailboxes: async () => [], readOps: async () => [], opFailures: () => [], getAccountsWithoutPasswords: async () => [] } }));
vi.mock('../../../services/db.js', () => db);
vi.mock('../../../services/db/index.js', () => db);
vi.mock('../../../services/cleanupApi', () => ({
  cleanupStatus: async () => null, cleanupRules: async () => ({ rules: [] }), onCleanupRun: async () => () => {},
  runCleanupNow: api.run, previewCleanup: api.preview,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('../../../hooks/usePremiumPricing.js', () => ({ usePremiumPriceBlurb: () => '' }));

const { StorageSettings } = await import('../StorageSettings');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const rule = { id: 'r1', account: 'all', folder: 'INBOX', age: 30, unit: 'days', action: 'delete', enabled: true };

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useSettingsStore.setState({ billingProfile: { hasSubscription: true, status: 'active', premiumAccess: true }, cleanupRules: [rule] });
  api.run.mockReset().mockResolvedValue({ started: true });
  api.preview.mockReset();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const press = () => { render(<StorageSettings accounts={[]} />); fireEvent.click(screen.getByRole('button', { name: 'Run All Now' })); };

it('shows how many emails would go and runs only after a yes', async () => {
  api.preview.mockResolvedValue({ ran: true, deleted: 1234, rules: [] });
  press();
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toMatch(/1.?234/);
  expect(api.run).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Run All Now' }));
  await waitFor(() => expect(api.run).toHaveBeenCalledTimes(1));
});

it('runs nothing when the count cannot be read', async () => {
  api.preview.mockRejectedValue(new Error('daemon away'));
  press();
  expect(await screen.findByText(/daemon away/)).toBeTruthy();
  expect(api.run).not.toHaveBeenCalled();
});

it('runs without asking when nothing would be deleted', async () => {
  api.preview.mockResolvedValue({ ran: true, deleted: 0, rules: [] });
  press();
  await waitFor(() => expect(api.run).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('alertdialog')).toBeNull();
});
