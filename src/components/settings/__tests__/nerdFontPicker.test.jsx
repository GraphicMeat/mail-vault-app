// @vitest-environment jsdom
// The More fonts picker's other provider, Nerd Fonts. The
// daemon is faked at its RPC edge; the fonts service in between is the real one.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
const daemonCall = vi.fn();
vi.mock('../../../services/daemonClient', () => ({ daemonCall: (...args) => daemonCall(...args) }));

import { AppearanceSettings } from '../AppearanceSettings';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useFontStore } from '../../../services/fontService';
import { t } from '../../../i18n';
import '../../../services/workflows/bindStoreActions';

const HACK = 'Hack Nerd Font';
let installed;
let answer;
beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })));
  installed = [];
  answer = { state: 'ready' };
  daemonCall.mockReset();
  daemonCall.mockImplementation(async (method, params) => {
    if (method === 'fonts.list') return { fonts: installed.map(family => ({ family })), downloading: [] };
    if (method === 'fonts.download') return { family: params.family, ...answer };
    if (method === 'fonts.remove') { installed = installed.filter(f => f !== params.family); return { removed: true }; }
    return { family: params?.family, faces: [] };
  });
  useFontStore.setState({ installed: [], progress: {}, errors: {} });
  useSettingsStore.setState({ appFont: 'instrument-sans', textScale: 1 });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const row = family => screen.getByTestId(`nerd-font-${family}`);
const openPicker = () => {
  render(<AppearanceSettings initialSection="text" />);
  fireEvent.click(screen.getByRole('button', { name: t('settings.text.moreFonts') }));
  fireEvent.click(screen.getByRole('button', { name: 'Nerd Fonts' }));
  return screen.getByRole('dialog');
};

describe('Nerd Fonts in Text settings', () => {
  it('More fonts opens on Google Fonts and switches provider and back', () => {
    render(<AppearanceSettings initialSection="text" />);
    const button = screen.getByRole('button', { name: t('settings.text.moreFonts') });
    expect(button.textContent).not.toContain('Google');
    fireEvent.click(button);
    const providers = screen.getByRole('group', { name: t('fonts.picker.provider') });
    const pressed = () => within(providers).getAllByRole('button').filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent);
    expect(within(providers).getAllByRole('button').map(b => b.textContent)).toEqual(['Google Fonts', 'Nerd Fonts']);
    expect(pressed()).toEqual(['Google Fonts']);
    fireEvent.click(within(providers).getByRole('button', { name: 'Nerd Fonts' }));
    expect(pressed()).toEqual(['Nerd Fonts']);
    expect(row(HACK)).toBeTruthy();
    fireEvent.click(within(providers).getByRole('button', { name: 'Google Fonts' }));
    expect(screen.queryByTestId(`nerd-font-${HACK}`)).toBeNull();
    expect(screen.getAllByTestId(/^google-font-/).length).toBeGreaterThan(0);
  });

  it('lists only Nerd Fonts, each with the font it is made from and its licence, and names GitHub', () => {
    const dialog = openPicker();
    expect(within(row('BlexMono Nerd Font')).getByText(/IBM Plex Mono/).textContent).toContain('OFL-1.1');
    expect(within(dialog).queryByTestId(/^google-font-/)).toBeNull();
    const note = within(dialog).getByRole('note').textContent;
    expect(note).toContain('GitHub');
    expect(note).not.toContain('Google');
    expect(daemonCall.mock.calls.every(([method]) => method === 'fonts.list')).toBe(true);
  });

  it('downloads the font picked and makes it the app font', async () => {
    openPicker();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'hack' } });
    fireEvent.click(within(row(HACK)).getByRole('button', { name: /^Hack/ }));
    await waitFor(() => expect(useSettingsStore.getState().appFont).toBe(`nerd:${HACK}`));
    expect(daemonCall).toHaveBeenCalledWith('fonts.download', { family: HACK, origin: 'settings' });
    const group = screen.getByRole('group', { name: t('settings.text.downloadedFonts') });
    expect(within(group).getByTestId(`font-nerd:${HACK}`).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps a failed download in view after the picker closes, and its retry sets the Nerd Font', async () => {
    answer = { state: 'failed', errorCode: 'E_FONT_OFFLINE' };
    openPicker();
    fireEvent.click(within(row(HACK)).getByRole('button', { name: /^Hack/ }));
    await waitFor(() => expect(within(row(HACK)).getByText(t('fonts.error.offline'))).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: t('common.close') }));
    answer = { state: 'ready' };
    fireEvent.click(within(await screen.findByTestId('font-download-status')).getByRole('button', { name: t('common.retry') }));
    await waitFor(() => expect(useSettingsStore.getState().appFont).toBe(`nerd:${HACK}`));
  });

  it('opens on the provider of the font in use', async () => {
    installed = [HACK];
    useSettingsStore.setState({ appFont: `nerd:${HACK}` });
    render(<AppearanceSettings initialSection="text" />);
    fireEvent.click(screen.getByRole('button', { name: t('settings.text.moreFonts') }));
    expect(row(HACK)).toBeTruthy();
  });

  it('goes back to the default font when the one in use is removed', async () => {
    installed = [HACK];
    useSettingsStore.setState({ appFont: `nerd:${HACK}` });
    openPicker();
    fireEvent.click(await within(row(HACK)).findByRole('button', { name: t('fonts.picker.remove', { family: HACK }) }));
    await waitFor(() => expect(useSettingsStore.getState().appFont).toBe('instrument-sans'));
  });
});
