// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { useThemeStore, PALETTES, selectCustomKey } from '../themeStore';
import { DEFAULT_CUSTOM_PALETTE } from '../../utils/customPalette';
import { getEmailColors } from '../../utils/mailChrome';

const attr = () => document.documentElement.getAttribute('data-palette');

beforeEach(() => {
  useThemeStore.setState({ palette: 'graphite' });
  document.documentElement.setAttribute('data-palette', 'graphite');
});

describe('themeStore palettes', () => {
  it('lists every palette, in the order the pickers show them', () => {
    expect(PALETTES).toEqual(['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'custom']);
  });

  it('accepts every listed palette and mirrors it on the root element', () => {
    for (const palette of PALETTES) {
      useThemeStore.getState().setPalette(palette);
      expect(useThemeStore.getState().palette).toBe(palette);
      expect(attr()).toBe(palette);
    }
  });

  it('rejects an unknown palette without touching state or the root element', () => {
    useThemeStore.getState().setPalette('teal');
    useThemeStore.getState().setPalette('magenta');
    expect(useThemeStore.getState().palette).toBe('teal');
    expect(attr()).toBe('teal');
  });

  it('initTheme restores a saved teal choice onto the root element', () => {
    useThemeStore.setState({ palette: 'teal' });
    useThemeStore.getState().initTheme();
    expect(attr()).toBe('teal');
  });
});

describe('themeStore custom palette', () => {
  it('starts from the default custom colours, keeps graphite the default, and persists both', () => {
    expect(useThemeStore.getState().customPalette).toEqual(DEFAULT_CUSTOM_PALETTE);
    const saved = useThemeStore.persist.getOptions().partialize(useThemeStore.getState());
    expect(saved).toHaveProperty('customPalette');
    expect(saved).toHaveProperty('palette');
  });

  it('stores one mode\'s colours normalized and draws them for the custom palette', () => {
    useThemeStore.getState().setCustomPalette('dark', { seed: { bg: '#123', text: '#eeeeee', accent: '#abcdef' }, over: { nope: '#000000' } });
    expect(useThemeStore.getState().customPalette.dark).toEqual({ seed: { bg: '#112233', text: '#eeeeee', accent: '#abcdef' }, over: {} });
    expect(useThemeStore.getState().customPalette.light).toEqual(DEFAULT_CUSTOM_PALETTE.light);
    useThemeStore.getState().setPalette('custom');
    expect(attr()).toBe('custom');
    expect(document.getElementById('mv-custom-palette').textContent).toContain('--mail-bg: #112233');
  });

  it('applies new custom colours before any subscriber hears of the change', () => {
    let seen = null;
    const stop = useThemeStore.subscribe(() => { seen = getEmailColors('dark', 'custom').background; });
    useThemeStore.getState().setCustomPalette('dark', { seed: { bg: '#0a1b2c', text: '#eeeeee', accent: '#abcdef' }, over: {} });
    useThemeStore.getState().replaceCustomPalette({ dark: { seed: { bg: '#0c1d2e', text: '#eeeeee', accent: '#abcdef' }, over: {} } });
    stop();
    expect(seen).toBe('#0c1d2e');
    expect(selectCustomKey({ palette: 'custom', customPalette: 'x' })).toBe('x');
    expect(selectCustomKey({ palette: 'slate', customPalette: 'x' })).toBeNull();
  });

  it('normalizes a saved custom palette on rehydrate', () => {
    const merge = useThemeStore.persist.getOptions().merge;
    const merged = merge({ palette: 'custom', customPalette: { dark: 'junk' } }, useThemeStore.getState());
    expect(merged.customPalette).toEqual(DEFAULT_CUSTOM_PALETTE);
    expect(merge({ palette: 'neon' }, useThemeStore.getState()).palette).toBe('graphite');
  });
});
