// @vitest-environment jsdom
// Storage says what it knows: the vault's real state, never a zero for a count that failed, and
// an action that failed.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';
import { setLocale, t } from '../../../i18n/index.js';

const m = vi.hoisted(() => ({ usage: vi.fn(), orphans: vi.fn(), purge: vi.fn(), send: vi.fn(async () => null), vault: vi.fn(async () => null) }));
const db = vi.hoisted(() => () => ({
  getStorageUsage: m.usage, getVaultOrphanStats: m.orphans, purgeVaultOrphans: m.purge,
  getCachedMailboxes: async () => [], saveAccount: async () => {}, readOps: async () => [], opFailures: () => [],
}));
vi.mock('../../../services/db.js', db);
vi.mock('../../../services/db/index.js', db);
vi.mock('../../../services/api', async orig => ({ ...(await orig()), vaultGetStatus: m.vault }));
vi.mock('../../../services/transport', async orig => ({ ...(await orig()), send: m.send }));
vi.mock('../../../services/nativePipeline', () => ({ stopNative: async () => {} }));
vi.mock('../../../services/cleanupApi', () => ({
  cleanupStatus: async () => null, cleanupRules: async () => ({ rules: [] }), onCleanupRun: async () => () => {}, runCleanupNow: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('../../../hooks/usePremiumPricing.js', () => ({ usePremiumPriceBlurb: () => '' }));

const { StorageSettings } = await import('../StorageSettings');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise(r => setTimeout(r, 0)); });
const open = async () => { render(<StorageSettings accounts={[]} />); await settle(); };
const press = async name => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };

beforeEach(async () => {
  await setLocale('en');
  m.usage.mockReset().mockResolvedValue({ totalMB: 3, emailCount: 12, vaultCount: 4 });
  m.orphans.mockReset().mockResolvedValue(null);
  m.purge.mockReset();
  m.send.mockReset().mockResolvedValue(null);
  m.vault.mockReset().mockResolvedValue({ status: 'ready', displayPath: '/Volumes/Mail', isCustom: true });
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.__TAURI__ = { core: { invoke: vi.fn(async () => null) } };
  useSettingsStore.setState({ vaultStatus: null, cleanupRules: [] });
});
afterEach(() => { cleanup(); delete window.__TAURI__; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('names the vault it found', async () => {
  await open();
  expect(screen.getByTestId('storage-status').dataset.tone).toBe('ok');
  expect(screen.getByText(t('settings.storage.vaultAvailable', { path: '/Volumes/Mail' }))).toBeTruthy();
});

it('a vault on a missing drive is not green', async () => {
  m.vault.mockResolvedValue({ status: 'missing', displayPath: '/Volumes/Mail', isCustom: true });
  await open();
  expect(screen.getByTestId('storage-status').dataset.tone).toBe('error');
  expect(screen.getByText(t('vaultAlert.mailvaultStoresMailWhichAvailable', { vaultStatus: '/Volumes/Mail' }))).toBeTruthy();
});

it('a vault that could not be checked is not green', async () => {
  m.vault.mockRejectedValue(new Error('no answer'));
  await open();
  expect(screen.getByTestId('storage-status').dataset.tone).toBe('idle');
  expect(screen.getByText(t('settings.storage.vaultUnknown'))).toBeTruthy();
});

it('a failed count says so, never zero, and can be tried again', async () => {
  m.usage.mockRejectedValueOnce(new Error('locked'));
  await open();
  expect(screen.getByText(t('settings.storage.usageUnavailable'))).toBeTruthy();
  await press(t('common.retry'));
  expect(screen.queryByText(t('settings.storage.usageUnavailable'))).toBeNull();
  expect(screen.getByText(/12/)).toBeTruthy();
});

it('a cache that could not be cleared says so', async () => {
  m.send.mockImplementation(async name => { if (name === 'maildir_clear_cache') throw new Error('disk is read-only'); return null; });
  await open();
  await press(t('settings.storage.clearCache'));
  await press(t('settings.storage.confirm'));
  expect(screen.getByRole('alert').textContent).toBe(t('settings.storage.clearCacheFailed', { err: 'disk is read-only' }));
});

it('previous-server emails that could not be deleted say so', async () => {
  m.orphans.mockResolvedValue({ count: 2, bytes: 10 });
  m.purge.mockRejectedValue(new Error('busy'));
  await open();
  fireEvent.click(await screen.findByRole('button', { name: t('common.delete') }));
  await press(t('settings.storage.deletePermanently'));
  expect(screen.getByRole('alert').textContent).toBe(t('settings.storage.previousServerDeleteFailed', { err: 'busy' }));
});

it('has no folder picker of its own, and erasing everything names the backup folder', async () => {
  vi.stubGlobal('showDirectoryPicker', vi.fn());
  await open();
  expect(screen.queryByText(/custom storage folder/i)).toBeNull();
  await press('Erase everything on this device');
  expect(screen.getByRole('alertdialog').textContent).toContain(t('settings.storage.backupFolderStays'));
});
