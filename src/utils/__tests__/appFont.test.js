// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

// The shell owns webview zoom (src-tauri/src/zoom.rs): the Settings text size
// is the base every window, the reading pop-out included, zooms from.
const invoke = vi.fn(() => Promise.resolve());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const scalesSent = () => invoke.mock.calls.filter(([command]) => command === 'set_text_scale').map(([, args]) => args.scale);
const loadFontFaces = vi.fn(() => Promise.resolve(true));
vi.mock('../../services/fontService', () => ({ loadFontFaces: (...args) => loadFontFaces(...args) }));

import { APP_FONTS, DEFAULT_APP_FONT, applyAppFont, applyTextScale, fontStack, normalizeAppFont, watchTextAppearance } from '../appFont';

const appliedFont = () => document.documentElement.style.getPropertyValue('--app-font');

afterEach(() => {
  delete window.__TAURI__;
  invoke.mockClear();
  loadFontFaces.mockClear();
});

describe('app font', () => {
  it('sets --app-font to each choice, and an unknown id to the default', () => {
    for (const { id, family } of APP_FONTS) {
      applyAppFont(id);
      expect(appliedFont(), id).toBe(fontStack(id));
      expect(appliedFont(), id).toContain(family ? `'${family}'` : 'system-ui');
    }
    applyAppFont('comic-sans');
    expect(appliedFont()).toBe(fontStack(DEFAULT_APP_FONT));
    expect(appliedFont()).toContain("'Instrument Sans'");
  });

  it('falls back to a monospace face for a coding font', () => {
    expect(fontStack('fira-code')).toMatch(/^'Fira Code', .*monospace$/);
    expect(fontStack('inter')).toMatch(/^'Inter', .*sans-serif$/);
  });
});

describe('a downloaded Google font as the app font', () => {
  it('is kept only when the catalogue lists it', () => {
    expect(normalizeAppFont('google:Roboto')).toBe('google:Roboto');
    expect(normalizeAppFont('google:Comic Sans MS')).toBe(DEFAULT_APP_FONT);
    expect(normalizeAppFont('google:')).toBe(DEFAULT_APP_FONT);
    expect(normalizeAppFont('Roboto')).toBe(DEFAULT_APP_FONT);
  });

  it('stacks the family over its category fallback, so text draws before the face loads', () => {
    expect(fontStack('google:Roboto')).toBe("'Roboto', system-ui, sans-serif");
    expect(fontStack('google:Lora')).toBe("'Lora', Georgia, serif");
    expect(fontStack('google:Evil'), 'unknown: the default').toBe(fontStack(DEFAULT_APP_FONT));
  });

  it('registers the face in this window when applied, and nothing for a bundled font', () => {
    applyAppFont('google:Lora');
    expect(appliedFont()).toBe("'Lora', Georgia, serif");
    expect(loadFontFaces).toHaveBeenCalledWith('Lora');
    loadFontFaces.mockClear();
    applyAppFont('inter');
    expect(loadFontFaces).not.toHaveBeenCalled();
  });
});

describe('a downloaded Nerd Font as the app font', () => {
  it('is kept only when the catalogue lists it, and only under its own prefix', () => {
    expect(normalizeAppFont('nerd:Hack Nerd Font')).toBe('nerd:Hack Nerd Font');
    for (const bad of ['nerd:Hack', 'nerd:', 'nerd:Roboto', 'google:Hack Nerd Font']) expect(normalizeAppFont(bad), bad).toBe(DEFAULT_APP_FONT);
  });

  it('stacks the family over its category fallback and registers the face', () => {
    expect(fontStack('nerd:Hack Nerd Font')).toBe("'Hack Nerd Font', ui-monospace, monospace");
    expect(fontStack('nerd:Arimo Nerd Font')).toBe("'Arimo Nerd Font', system-ui, sans-serif");
    applyAppFont('nerd:Hack Nerd Font');
    expect(loadFontFaces).toHaveBeenCalledWith('Hack Nerd Font');
  });
});

describe('a font installed on this computer as the app font', () => {
  it('is kept by its name alone: another computer may not have it, and the list is not read here', () => {
    expect(normalizeAppFont('local:Avenir Next')).toBe('local:Avenir Next');
    expect(normalizeAppFont('local:ヒラギノ角ゴシック')).toBe('local:ヒラギノ角ゴシック');
    for (const bad of ['local:', 'local:   ', 'local:a\nb', `local:${'x'.repeat(201)}`]) {
      expect(normalizeAppFont(bad), JSON.stringify(bad)).toBe(DEFAULT_APP_FONT);
    }
  });

  it('stacks the family over the system font, and a name cannot end its own quotes', () => {
    expect(fontStack('local:Avenir Next')).toBe("'Avenir Next', system-ui, sans-serif");
    expect(fontStack("local:Bob's \\ Font")).toBe("'Bob\\'s \\\\ Font', system-ui, sans-serif");
  });

  it('is drawn by name: nothing is downloaded or registered', () => {
    applyAppFont('local:Avenir Next');
    expect(appliedFont()).toBe("'Avenir Next', system-ui, sans-serif");
    expect(loadFontFaces).not.toHaveBeenCalled();
  });
});

describe('text scale', () => {
  it('hands the size to the shell, which zooms every window from it', async () => {
    window.__TAURI__ = {};
    await applyTextScale(1.25);
    expect(scalesSent()).toEqual([1.25]);
  });

  it('sends an unknown factor as 100%', async () => {
    window.__TAURI__ = {};
    await applyTextScale(7);
    expect(scalesSent()).toEqual([1]);
  });

  it('does nothing outside Tauri', async () => {
    await applyTextScale(1.5);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('watching the settings store', () => {
  function fakeStore(state) {
    const listeners = [];
    const finished = [];
    let hydrated = false;
    return {
      getState: () => state,
      subscribe: fn => { listeners.push(fn); return () => {}; },
      persist: { hasHydrated: () => hydrated, onFinishHydration: fn => finished.push(fn) },
      set(patch) { state = { ...state, ...patch }; listeners.forEach(fn => fn(state)); },
      hydrate(patch) { this.set(patch); hydrated = true; finished.forEach(fn => fn(state)); },
    };
  }

  it('applies the font at once, zooms only once the saved size is known, and follows changes', async () => {
    window.__TAURI__ = {};
    const store = fakeStore({ appFont: 'instrument-sans', textScale: 1 });
    watchTextAppearance(store);
    expect(appliedFont()).toBe(fontStack('instrument-sans'));
    expect(scalesSent()).toEqual([]);

    store.hydrate({ appFont: 'inter', textScale: 1.25 });
    await Promise.resolve();
    await Promise.resolve();
    expect(appliedFont()).toBe(fontStack('inter'));
    await vi.waitFor(() => expect(scalesSent()).toEqual([1.25]));

    store.set({ textScale: 0.9 });
    await vi.waitFor(() => expect(scalesSent()).toEqual([1.25, 0.9]));
    store.set({ language: 'de' });
    await Promise.resolve();
    expect(scalesSent()).toEqual([1.25, 0.9]);
  });
});
