// @vitest-environment jsdom

/** What an account's backup keeps: the switches write `backupModes`, which the daemon reads. */
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import BackupMode from '../BackupMode';
import BackupVerificationTree from '../BackupVerificationTree';
import { BackupLanes } from '../BackupCoverage';
import { useSettingsStore } from '../../../stores/settingsStore';

const GMAIL = { id: 'g', email: 'luke@mock.test', imapHost: 'imap.gmail.com' };
const OTHER = { id: 'o', email: 'leia@mock.test', imapHost: 'imap.mock.test' };
const mode = id => useSettingsStore.getState().backupModes[id];
const flip = key => fireEvent.click(screen.getByTestId(`backup-mode-${key}`));

beforeEach(() => useSettingsStore.setState({ billingProfile: { premiumAccess: true, clientAccessGranted: true, hasSubscription: true, status: 'active' }, backupModes: {}, fetchModes: {}, fetchMode: 'keepRecent' }));
afterEach(cleanup);

it('offers Gmail its All Mail alone, with Spam and Bin on request', () => {
  render(<BackupMode account={GMAIL} hasFolder />);
  expect(screen.queryByTestId('backup-mode-junk')).toBeNull();
  flip('allMail');
  flip('junk');
  expect(mode('g')).toEqual({ onlyAllMail: true, junk: true });
});

it('has no All Mail switch for another provider', () => {
  render(<BackupMode account={OTHER} hasFolder />);
  expect(screen.queryByTestId('backup-mode-allMail')).toBeNull();
  flip('archive');
  expect(mode('o')).toEqual({ archive: true });
});

it('makes a Gmail archive of All Mail, and frees this computer only when asked', () => {
  render(<BackupMode account={GMAIL} hasFolder />);
  expect(screen.queryByTestId('backup-mode-freeUp')).toBeNull();
  flip('archive');
  expect(mode('g')).toEqual({ archive: true, onlyAllMail: true });
  expect(screen.getByTestId('backup-mode-allMail').disabled).toBe(true);
  flip('freeUp');
  expect(mode('g').freeUp).toBe(true);
  // Off with the archive: a full copy never deletes this computer's.
  flip('archive');
  expect(mode('g')).toEqual({ archive: false, freeUp: false, onlyAllMail: true });
});

it('needs a backup folder for an archive, and leads to it', () => {
  const choose = vi.fn();
  render(<BackupMode account={GMAIL} hasFolder={false} onChooseFolder={choose} />);
  expect(screen.getByTestId('backup-mode-archive').disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Choose Folder' }));
  expect(choose).toHaveBeenCalled();
});

it('says that Hoarder fills the freed space again', () => {
  useSettingsStore.setState({ backupModes: { g: { archive: true, freeUp: true } }, fetchModes: { g: 'hoarder' } });
  render(<BackupMode account={GMAIL} hasFolder />);
  expect(screen.getByText(/Keep everything \(Hoarder\) downloads/)).toBeTruthy();
});

it('shows an archive as the one place it is', () => {
  const coverage = { emails: 9, vault: 7, copied: 7, complete: true, archive: true };
  render(<BackupLanes coverage={coverage} folderPath="/Volumes/Archive" />);
  expect(screen.queryByTestId('backup-lane-vault')).toBeNull();
  expect(screen.getByTestId('backup-lane-folder').textContent).toContain('2 emails still to download');
  render(<BackupVerificationTree data={{ archive: true, exact: true, external_available: true, total_server: 9, total_app: 0, total_app_have: 0,
    total_external: 9, total_external_have: 9, folders: [{ path: 'All', name: 'All', server_count: 9, app_count: 0, app_have: 0, external_count: 9, external_have: 9, children: [] }] }} />);
  expect(screen.queryByTestId('backup-verify-vaultHas')).toBeNull();
  expect(screen.getByTestId('backup-verify-folderHas')).toBeTruthy();
});
