// @vitest-environment jsdom
// Fonts installed on this computer: the picker, and the Text settings that open it. The daemon is
// faked at its RPC edge.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
const daemonCall = vi.fn();
vi.mock('../../../services/daemonClient', () => ({ daemonCall: (...args) => daemonCall(...args) }));
// jsdom has no layout: the first ten rows stand for the ones on screen.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }) => ({
    getTotalSize: () => count * estimateSize(),
    getVirtualItems: () => Array.from({ length: Math.min(count, 10) }, (_, index) => ({ index, key: index, start: index * estimateSize(), size: estimateSize() })),
    scrollToIndex: () => {}, scrollToOffset: () => {},
  }),
}));

import { AppearanceSettings } from '../AppearanceSettings';
import { useSettingsStore } from '../../../stores/settingsStore';
import { t } from '../../../i18n';
import '../../../services/workflows/bindStoreActions';

let families;
beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })));
  families = ['Avenir Next', 'Futura', 'Wingdings'];
  daemonCall.mockReset();
  daemonCall.mockImplementation(async method => {
    if (method === 'fonts.installed') {
      if (families instanceof Error) throw families;
      return { families };
    }
    return { fonts: [], downloading: [] };
  });
  useSettingsStore.setState({ appFont: 'instrument-sans', textScale: 1 });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const asked = () => daemonCall.mock.calls.filter(([method]) => method === 'fonts.installed').length;
const row = family => screen.findByTestId(`local-font-${family}`);
const openPicker = () => {
  render(<AppearanceSettings initialSection="text" />);
  fireEvent.click(screen.getByRole('button', { name: t('settings.text.localFonts') }));
};

describe('fonts installed on this computer', () => {
  // The phone has no list of its fonts to read.
  it('is not offered on the phone', () => {
    vi.stubEnv('ARIA_PHONE', 'true');
    try {
      render(<AppearanceSettings initialSection="text" />);
      expect(screen.getByRole('button', { name: t('settings.text.moreFonts') })).toBeTruthy();
      expect(screen.queryByRole('button', { name: t('settings.text.localFonts') })).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });

  it('reads the list only when the picker opens', async () => {
    render(<AppearanceSettings initialSection="text" />);
    expect(asked()).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: t('settings.text.localFonts') }));
    await row('Futura');
    expect(asked()).toBe(1);
  });

  it('previews each font as an email row drawn in it, named in a font that can be read', async () => {
    openPicker();
    const futura = await row('Futura');
    const preview = futura.querySelector('[data-font-preview]');
    expect(preview.style.fontFamily).toContain('Futura');
    expect(preview.getAttribute('aria-hidden')).toBe('true');
    expect(preview.textContent).toContain('Nell Okafor');
    expect(preview.textContent).toContain(t('settings.preview.subject'));
    expect(preview.textContent).toContain(t('listPreview.sample'));
    // A symbol font cannot spell its own name, nor the picker's text once it is the app font.
    expect(screen.getByRole('dialog').style.fontFamily).toContain('Instrument Sans');
    const name = within(futura).getByRole('button', { name: 'Futura' });
    expect(name.closest('[data-font-preview]')).toBeNull();
    expect(name.style.fontFamily).toBe('');
  });

  it('draws only the rows on screen, however many fonts there are', async () => {
    families = Array.from({ length: 800 }, (_, i) => `Font ${String(i).padStart(3, '0')}`);
    openPicker();
    await row('Font 000');
    expect(screen.getAllByTestId(/^local-font-/)).toHaveLength(10);
  });

  it('searches by name', async () => {
    openPicker();
    await row('Futura');
    const box = screen.getByRole('searchbox', { name: t('fonts.picker.search') });
    fireEvent.change(box, { target: { value: 'AVEN' } });
    expect(screen.getAllByTestId(/^local-font-/).map(el => el.dataset.testid)).toEqual(['local-font-Avenir Next']);
    fireEvent.change(box, { target: { value: 'zzzz' } });
    expect(screen.getByText(t('fonts.picker.noMatch'))).toBeTruthy();
  });

  it('makes the picked font the app font, closes, and shows it as the choice in Settings', async () => {
    openPicker();
    fireEvent.click(within(await row('Futura')).getByRole('button', { name: 'Futura' }));
    expect(useSettingsStore.getState().appFont).toBe('local:Futura');
    await waitFor(() => expect(screen.queryByTestId('local-font-Futura')).toBeNull());
    const group = screen.getByRole('group', { name: t('settings.text.localFontsHeading') });
    const choice = within(group).getByRole('button', { name: 'Futura' });
    expect(choice.getAttribute('aria-pressed')).toBe('true');
    expect(choice.style.fontFamily).toContain('Futura');
  });

  it('marks the font in use in the list', async () => {
    useSettingsStore.setState({ appFont: 'local:Futura' });
    openPicker();
    expect(within(await row('Futura')).getByRole('button', { name: 'Futura' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(await row('Wingdings')).getByRole('button', { name: 'Wingdings' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('says when the list could not be read, and reads it again on Retry', async () => {
    families = new Error('daemon not up');
    openPicker();
    expect(await screen.findByText(t('fonts.local.failed'))).toBeTruthy();
    families = ['Futura'];
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }));
    await row('Futura');
    expect(screen.queryByText(t('fonts.local.failed'))).toBeNull();
  });
});
