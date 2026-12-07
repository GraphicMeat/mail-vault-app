// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { AppearanceSettings } from '../AppearanceSettings';
import { useThemeStore } from '../../../stores/themeStore';
import { DEFAULT_CUSTOM_PALETTE, DESK_TOKENS } from '../../../utils/customPalette';
import { PALETTE_TOKENS } from '../../../utils/paletteTokens';
import { t } from '../../../i18n';

vi.mock('../QuickActionsSettings', () => ({ QuickActionsSettings: () => <div data-testid="quick-actions-settings" /> }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  useThemeStore.setState({ theme: 'dark', palette: 'graphite', customPalette: structuredClone(DEFAULT_CUSTOM_PALETTE) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const custom = () => useThemeStore.getState().customPalette;
const editor = () => screen.getByRole('region', { name: t('settings.colors.customTitle', { mode: t('settings.colors.dark') }) });
const pickCustom = () => {
  const palettes = screen.getByRole('group', { name: t('settings.colors.palette') });
  fireEvent.click(within(palettes).getByRole('button', { name: t('settings.colors.custom') }));
};

describe('custom palette editor', () => {
  it('appears only once Custom is picked, and edits the current mode', () => {
    render(<AppearanceSettings />);
    expect(screen.queryByRole('region', { name: t('settings.colors.customTitle', { mode: t('settings.colors.dark') }) })).toBeNull();
    pickCustom();
    expect(useThemeStore.getState().palette).toBe('custom');
    const hex = within(editor()).getByRole('textbox', { name: t('settings.colors.hexOf', { name: t('settings.colors.seedBg') }) });
    fireEvent.change(hex, { target: { value: '#202020' } });
    expect(custom().dark.seed.bg).toBe('#202020');
    expect(custom().light).toEqual(DEFAULT_CUSTOM_PALETTE.light);
  });

  it('applies pasted codes and lists every desk color under Advanced', () => {
    useThemeStore.setState({ palette: 'custom' });
    render(<AppearanceSettings />);
    const box = within(editor()).getByRole('textbox', { name: t('settings.colors.pasteTitle') });
    fireEvent.change(box, { target: { value: '#101010 #fafafa #aabbcc' } });
    fireEvent.click(within(editor()).getByRole('button', { name: t('settings.colors.applyPaste') }));
    expect(custom().dark.seed).toEqual({ bg: '#101010', text: '#fafafa', accent: '#aabbcc' });
    const advanced = within(editor()).getByText(t('settings.colors.advanced', { n: DESK_TOKENS.length })).closest('details');
    expect(within(advanced).getAllByRole('textbox')).toHaveLength(DESK_TOKENS.length);
  });

  it('says when nothing in the paste is a color, and changes nothing', () => {
    useThemeStore.setState({ palette: 'custom' });
    render(<AppearanceSettings />);
    fireEvent.change(within(editor()).getByRole('textbox', { name: t('settings.colors.pasteTitle') }), { target: { value: 'no colors here' } });
    fireEvent.click(within(editor()).getByRole('button', { name: t('settings.colors.applyPaste') }));
    expect(within(editor()).getByText(t('settings.colors.pasteNothing'))).toBeTruthy();
    expect(custom()).toEqual(DEFAULT_CUSTOM_PALETTE);
  });

  it('starts from a palette, resets advanced colors, and warns without blocking', () => {
    useThemeStore.setState({ palette: 'custom' });
    render(<AppearanceSettings />);
    fireEvent.change(within(editor()).getByRole('combobox', { name: t('settings.colors.startFrom') }), { target: { value: 'slate' } });
    expect(custom().dark.seed.bg).toBe(PALETTE_TOKENS.slate.dark.bg);
    expect(custom().dark.over.surface).toBe(PALETTE_TOKENS.slate.dark.surface);
    fireEvent.click(within(editor()).getByRole('button', { name: t('common.reset') }));
    expect(custom().dark.over).toEqual({});
    expect(within(editor()).getByText(t('settings.colors.contrastOk'))).toBeTruthy();
    fireEvent.change(within(editor()).getByRole('textbox', { name: t('settings.colors.hexOf', { name: t('settings.colors.seedAccent') }) }), { target: { value: '#10b981' } });
    expect(custom().dark.seed.accent).toBe('#10b981');
    expect(within(editor()).getByText(t('settings.colors.warn.vault'), { exact: false })).toBeTruthy();
  });

  it('names the colors that stay fixed', () => {
    useThemeStore.setState({ palette: 'custom' });
    render(<AppearanceSettings />);
    expect(within(editor()).getByText(t('settings.colors.locked'), { exact: false })).toBeTruthy();
  });
});
