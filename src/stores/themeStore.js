import { rememberTheme } from '../utils/launchTheme';
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { safeStorage } from './safeStorage';
import { applyCustomPalette, normalizeCustomPalette } from '../utils/customPalette';

// What the reader surfaces render in: the transient capture override (the
// social export shooting the app in the other theme) or the real theme.
export const selectTheme = (s) => s.captureTheme ?? s.theme;

// Every desk palette, in the order the pickers show them. Blue is the
// default; Teal and the muted greys (Mono, Slate, Stone, Sage, Clay) are extra
// sets, not replacements. Custom is the person's own colours (utils/customPalette.js).
export const PALETTES = ['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'blue', 'custom'];

export const useThemeStore = create(
  persist(
    (set, get) => ({
      theme: (typeof document !== 'undefined' && document.documentElement.dataset.shell && document.documentElement.dataset.theme)
        || (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
      palette: 'blue', // one of PALETTES; independent of light/dark
      // The Custom palette's colours, per theme: { dark: { seed, over }, light: { seed, over } }.
      // Kept while another palette is picked, so switching back finds them.
      customPalette: normalizeCustomPalette(null),
      // Transient override for a capture ('light' | 'dark' | null); never
      // persisted and kept apart from `theme` so nothing that follows the real
      // theme (other windows, settings) sees it.
      captureTheme: null,
      // Transient mail (message content) theme for a capture, over the reader's
      // own choice; never persisted, like captureTheme.
      captureMailTheme: null,

      toggleTheme: () => {
        const newTheme = get().theme === 'dark' ? 'light' : 'dark';
        set({ theme: newTheme });
        document.documentElement.setAttribute('data-theme', newTheme);
      },
      
      setTheme: (theme) => {
        if (!['light', 'dark'].includes(theme)) return;
        set({ theme });
        document.documentElement.setAttribute('data-theme', theme);
      },

      setCaptureTheme: (theme) => {
        const next = theme === 'light' || theme === 'dark' ? theme : null;
        set({ captureTheme: next });
        document.documentElement.setAttribute('data-theme', next ?? get().theme);
      },

      setCaptureMailTheme: (theme) => {
        set({ captureMailTheme: theme === 'light' || theme === 'dark' ? theme : null });
      },

      setPalette: (palette) => {
        if (!PALETTES.includes(palette)) return;
        set({ palette });
        if (palette === 'custom') applyCustomPalette(get().customPalette);
        document.documentElement.setAttribute('data-palette', palette);
      },

      /** One theme's custom colours (`{ seed, over }`), normalized, drawn at once. */
      setCustomPalette: (mode, entry) => {
        if (mode !== 'dark' && mode !== 'light') return;
        const customPalette = normalizeCustomPalette({ ...get().customPalette, [mode]: entry });
        // Applied first: subscribers rebuild email bodies from the colours mailChrome holds.
        applyCustomPalette(customPalette);
        set({ customPalette });
      },

      /** Both themes at once: another window's change, relayed. */
      replaceCustomPalette: (value) => {
        const customPalette = normalizeCustomPalette(value);
        applyCustomPalette(customPalette);
        set({ customPalette });
      },
      
      initTheme: () => {
        const theme = get().captureTheme ?? get().theme;
        document.documentElement.setAttribute('data-theme', theme);
        applyCustomPalette(get().customPalette);
        document.documentElement.setAttribute('data-palette', get().palette || 'blue');
      }
    }),
    {
      name: 'mailvault-theme',
      storage: createJSONStorage(() => safeStorage),
      partialize: (s) => ({ theme: s.theme, palette: s.palette, customPalette: s.customPalette }),
      // A palette this build does not know falls back to the current one; the custom colours
      // are normalized (an older document has none).
      merge: (persisted, current) => ({
        ...current,
        ...(persisted || {}),
        palette: PALETTES.includes(persisted?.palette) ? persisted.palette : current.palette,
        customPalette: normalizeCustomPalette(persisted?.customPalette),
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        state.initTheme();
        rememberTheme(state.theme);
      },
    }
  )
);

// Temporary export themes never become the next launch theme.
useThemeStore.subscribe((state, previous) => {
  if (state.theme !== previous.theme && typeof document !== 'undefined') rememberTheme(state.theme);
});
