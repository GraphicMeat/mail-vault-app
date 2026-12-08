// @vitest-environment jsdom
// Download modes (Track H, H5): the picker Settings > Storage and onboarding
// share, and its per-account form in Settings > Accounts.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../../services/daemonClient', () => ({ daemonCall: vi.fn(async () => ({ ok: true })) }));

import { DownloadModeControl } from '../DownloadModeControl';
import { useSettingsStore } from '../../../stores/settingsStore';
import { t } from '../../../i18n';
import en from '../../../i18n/locales/en.json';

const PREMIUM = { hasSubscription: true, status: 'active', premiumAccess: true };
const radio = (name) => screen.getByRole('radio', { name });
const hoarder = () => radio(new RegExp(t('settings.storage.modeHoarder')));

beforeEach(() => {
  useSettingsStore.setState({
    billingProfile: null, shareGrant: null,
    fetchMode: 'keepRecent', fetchModes: {}, localCacheDurationMonths: 3,
  });
});
afterEach(cleanup);

describe('DownloadModeControl', () => {
  it('offers the four modes with Keep Recent chosen by default', () => {
    render(<DownloadModeControl />);
    for (const key of ['modeOnDemand', 'modeKeepRecent', 'modeIndexOnly']) {
      expect(radio(t(`settings.storage.${key}`))).toBeTruthy();
    }
    expect(hoarder()).toBeTruthy();
    expect(radio(t('settings.storage.modeKeepRecent')).getAttribute('aria-checked')).toBe('true');
  });

  it('says backups and archived mail are never removed', () => {
    render(<DownloadModeControl />);
    expect(screen.getByText(t('settings.storage.modeNeverRemoves'))).toBeTruthy();
  });

  it('On Demand says full-text search covers only mail kept on this computer', () => {
    useSettingsStore.setState({ fetchMode: 'onDemand' });
    render(<DownloadModeControl />);
    expect(screen.getByText(t('settings.storage.modeHintOnDemand'))).toBeTruthy();
    expect(t('settings.storage.modeHintOnDemand')).toMatch(/full-text search covers only mail kept on this computer/i);
  });

  it('shows the 1/3/6/12 month window for Keep Recent and Index Only, not for the others', () => {
    const { rerender } = render(<DownloadModeControl />);
    const windowPicker = () => screen.queryByRole('radiogroup', { name: t('settings.storage.keepWindow') });
    expect(windowPicker()).toBeTruthy();
    fireEvent.click(radio(t('settings.storage.year1')));
    expect(useSettingsStore.getState().localCacheDurationMonths).toBe(12);

    fireEvent.click(radio(t('settings.storage.modeIndexOnly')));
    rerender(<DownloadModeControl />);
    // Index Only removes mail after indexing, so its window is not "kept".
    expect(windowPicker()).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: t('settings.storage.indexWindow') })).toBeTruthy();

    fireEvent.click(radio(t('settings.storage.modeOnDemand')));
    rerender(<DownloadModeControl />);
    expect(windowPicker()).toBeNull();
  });

  it('marks Hoarder as Premium and, without Premium, offers the upgrade and keeps the mode', () => {
    const onUpgrade = vi.fn();
    render(<DownloadModeControl onUpgrade={onUpgrade} />);
    expect(hoarder().textContent).toContain(t('common.premium'));

    fireEvent.click(hoarder());
    expect(useSettingsStore.getState().fetchMode).toBe('keepRecent');
    fireEvent.click(screen.getByTestId('download-mode-upgrade'));
    expect(onUpgrade).toHaveBeenCalledOnce();
  });

  it('lets Premium choose Hoarder', () => {
    useSettingsStore.setState({ billingProfile: PREMIUM });
    render(<DownloadModeControl />);
    fireEvent.click(hoarder());
    expect(useSettingsStore.getState().fetchMode).toBe('hoarder');
    expect(screen.queryByTestId('download-mode-no-premium')).toBeNull();
  });

  it('keeps an already-migrated Hoarder selected without Premium, and says what that means', () => {
    useSettingsStore.setState({ fetchMode: 'hoarder', localCacheDurationMonths: 12 });
    render(<DownloadModeControl />);
    expect(hoarder().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('download-mode-no-premium').textContent)
      .toBe(t('settings.storage.hoarderWithoutPremium'));
    expect(useSettingsStore.getState().fetchMode).toBe('hoarder');
  });
});

describe('DownloadModeControl edge cases (fix round 1)', () => {
  it('shows a saved Keep Recent window of 0 as its own checked, focusable choice', () => {
    useSettingsStore.setState({ fetchMode: 'keepRecent', localCacheDurationMonths: 0 });
    render(<DownloadModeControl />);
    const all = radio(t('settings.storage.keepAllMail'));
    expect(all.getAttribute('aria-checked')).toBe('true');
    expect(all.tabIndex).toBe(0);
    fireEvent.click(radio(t('settings.storage.mo6')));
    expect(useSettingsStore.getState().localCacheDurationMonths).toBe(6);
  });

  it('offers no "All mail" choice for an ordinary window', () => {
    render(<DownloadModeControl />);
    expect(screen.queryByRole('radio', { name: t('settings.storage.keepAllMail') })).toBeNull();
  });

  it('warns a free Hoarder that leaving is one way, and says nothing to Premium', () => {
    useSettingsStore.setState({ fetchMode: 'hoarder' });
    const { rerender } = render(<DownloadModeControl />);
    expect(screen.getByTestId('download-mode-hoarder-one-way').textContent).toBe(t('settings.storage.hoarderOneWay'));

    useSettingsStore.setState({ billingProfile: PREMIUM });
    rerender(<DownloadModeControl />);
    expect(screen.queryByTestId('download-mode-hoarder-one-way')).toBeNull();
  });

  it('Keep Recent copy says older copies may be removed, not that they are', () => {
    expect(t('settings.storage.modeHintKeepRecent')).toMatch(/may be removed/);
  });

  // A user read "Keep mail from the last 1 year" as how far back the backup goes.
  it('the window reads as offline copies and explains older mail, Archive and backups under the picker', () => {
    expect(t('settings.storage.keepWindow')).toMatch(/offline/i);
    const { rerender } = render(<DownloadModeControl />);
    const hint = screen.getByTestId('download-mode-window-hint');
    expect(hint.textContent).toBe(t('settings.storage.keepWindowHint'));

    fireEvent.click(radio(t('settings.storage.modeIndexOnly')));
    rerender(<DownloadModeControl />);
    expect(screen.getByTestId('download-mode-window-hint').textContent).toBe(t('settings.storage.indexWindowHint'));

    for (const key of ['settings.storage.keepWindowHint', 'settings.storage.indexWindowHint']) {
      expect(t(key)).toMatch(/server/);
      expect(t(key)).toMatch(/does not limit Archive or backups/);
    }
  });
});

describe('DownloadModeControl for one account', () => {
  it('starts on "Use default", persists an override, and goes back to the default', () => {
    render(<DownloadModeControl accountId="acct1" />);
    const useDefault = radio(t('settings.storage.useDefaultMode', { mode: t('settings.storage.modeKeepRecent') }));
    expect(useDefault.getAttribute('aria-checked')).toBe('true');
    // The window is global: it lives with the default, not the account.
    expect(screen.queryByRole('radiogroup', { name: t('settings.storage.keepWindow') })).toBeNull();

    fireEvent.click(radio(t('settings.storage.modeOnDemand')));
    expect(useSettingsStore.getState().fetchModes).toEqual({ acct1: 'onDemand' });
    expect(useSettingsStore.getState().fetchMode).toBe('keepRecent');

    fireEvent.click(useDefault);
    expect(useSettingsStore.getState().fetchModes).toEqual({});
  });
});

describe('Hoarder explained (Part C)', () => {
  const trigger = () => screen.getByRole('button', { name: t('settings.storage.hoarderOrBackup') });

  it('uses the Hoarder hint key for Hoarder and says what it does and does not do', () => {
    useSettingsStore.setState({ billingProfile: PREMIUM, fetchMode: 'hoarder' });
    render(<DownloadModeControl />);
    expect(screen.getByText(t('settings.storage.modeHintHoarder'))).toBeTruthy();
    const hint = en['settings.storage.modeHintHoarder'];
    expect(hint).toMatch(/1,000 MB a day per account/);
    expect(hint).toMatch(/daily download limit/);
    expect(hint).toMatch(/Nothing is removed automatically/);
    expect(hint).toMatch(/stay after mail is deleted from the server/);
    expect(hint).toMatch(/Clear Cache removes/);
    expect(hint).toMatch(/Archive or a backup/);
    expect(hint).not.toMatch(/\u2014/);
  });

  it('opens a "Hoarder or backup?" comparison next to the mode picker and closes it again', async () => {
    render(<DownloadModeControl />);
    expect(screen.queryByRole('dialog')).toBeNull();
    trigger().focus();
    fireEvent.click(trigger());

    const dialog = screen.getByRole('dialog', { name: t('settings.storage.hoarderOrBackup') });
    const rows = within(dialog).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(t('settings.storage.modeHoarder'));
    expect(rows[0].textContent).toContain(t('settings.storage.hoarderOrBackupHoarder'));
    expect(rows[1].textContent).toContain(t('settings.storage.hoarderOrBackupArchiveTitle'));
    expect(rows[1].textContent).toContain(t('settings.storage.hoarderOrBackupArchive'));

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger());
  });

  it('offers the comparison in a per-account picker too', () => {
    render(<DownloadModeControl accountId="acct1" />);
    expect(trigger()).toBeTruthy();
  });
});

describe('Clear Cache copy (Part C)', () => {
  it('says Clear Cache also removes mail Hoarder downloaded, and archived mail is kept', () => {
    const text = en['settings.storage.removesAllCachedEmlFiles'];
    expect(text).toMatch(/Hoarder/);
    expect(text).toMatch(/Archived emails are preserved/);
    expect(text).not.toMatch(/\u2014/);
  });

  // Onboarding draws each mode as a card with a picture of what stays on this
  // computer; Settings keeps the segmented control. Same setting, same gate.
  describe('cards variant', () => {
    // The keep-window picker is segmented in both; the mode group is the one named Download mode.
    const modeGroup = () => screen.getByRole('radiogroup', { name: t('settings.storage.downloadMode') });
    it('Settings keeps the segmented control', () => {
      render(<DownloadModeControl />);
      expect(modeGroup().classList.contains('segmented-choice')).toBe(true);
      expect(screen.getByTestId('download-mode').querySelector('.choice-cards')).toBeNull();
    });

    it('draws each mode as a card with its picture', () => {
      render(<DownloadModeControl variant="cards" />);
      const mode = screen.getByTestId('download-mode');
      expect(modeGroup().classList.contains('choice-cards')).toBe(true);
      for (const m of ['onDemand', 'keepRecent', 'indexOnly', 'hoarder']) {
        expect(mode.querySelector(`[data-mode-picture="${m}"]`), m).toBeTruthy();
      }
      fireEvent.click(radio(t('settings.storage.modeOnDemand')));
      expect(useSettingsStore.getState().fetchMode).toBe('onDemand');
    });

    it('still holds Hoarder behind Premium', () => {
      render(<DownloadModeControl variant="cards" />);
      fireEvent.click(hoarder());
      expect(useSettingsStore.getState().fetchMode).toBe('keepRecent');
      expect(screen.getByTestId('download-mode-upsell')).toBeTruthy();
    });
  });
});
