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

// The system's light or dark now (light when it cannot tell, as launch-theme.js decides).
const DARK_QUERY = '(prefers-color-scheme: dark)';
export function systemTheme() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light';
}
const THEME_MODES = ['system', 'light', 'dark'];
// The theme picker's choices, in order.
export const THEME_CHOICES = THEME_MODES;
let watchingSystem = false;

export const useThemeStore = create(
  persist(
    (set, get) => ({
      // `themeMode`: what the person picked, 'system' (the default: follow the system's light or
      // dark, live) or a fixed 'light' / 'dark'. `theme`: the one drawn now, always light or dark.
      themeMode: 'system',
      theme: (typeof document !== 'undefined' && document.documentElement.dataset.shell && document.documentElement.dataset.theme)
        || systemTheme(),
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

      toggleTheme: () => get().setTheme(get().theme === 'dark' ? 'light' : 'dark'),

      /** 'system', 'light' or 'dark'. */
      setTheme: (mode) => {
        if (!THEME_MODES.includes(mode)) return;
        const theme = mode === 'system' ? systemTheme() : mode;
        set({ themeMode: mode, theme });
        document.documentElement.setAttribute('data-theme', get().captureTheme ?? theme);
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
        if (get().themeMode === 'system' && get().theme !== systemTheme()) set({ theme: systemTheme() });
        if (!watchingSystem && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
          watchingSystem = true;
          const media = window.matchMedia(DARK_QUERY);
          const follow = () => {
            if (get().themeMode !== 'system') return;
            const next = systemTheme();
            set({ theme: next });
            document.documentElement.setAttribute('data-theme', get().captureTheme ?? next);
          };
          if (media.addEventListener) media.addEventListener('change', follow);
          else media.addListener?.(follow);
        }
        const theme = get().captureTheme ?? get().theme;
        document.documentElement.setAttribute('data-theme', theme);
        applyCustomPalette(get().customPalette);
        document.documentElement.setAttribute('data-palette', get().palette || 'blue');
      }
    }),
    {
      name: 'mailvault-theme',
      storage: createJSONStorage(() => safeStorage),
      // Following the system stores no fixed theme, so nothing (the shell's launch paint included)
      // pins the one drawn at the moment.
      partialize: (s) => (s.themeMode === 'system'
        ? { themeMode: s.themeMode, palette: s.palette, customPalette: s.customPalette }
        : { theme: s.theme, themeMode: s.themeMode, palette: s.palette, customPalette: s.customPalette }),
      // A palette this build does not know falls back to the current one; the custom colours
      // are normalized (an older document has none).
      // A document from before system mode keeps the theme it saved.
      merge: (persisted, current) => {
        const saved = persisted?.theme === 'light' || persisted?.theme === 'dark' ? persisted.theme : null;
        const themeMode = THEME_MODES.includes(persisted?.themeMode) ? persisted.themeMode : saved || 'system';
        return {
        ...current,
        ...(persisted || {}),
        themeMode,
        theme: themeMode === 'system' ? current.theme : themeMode,
        palette: PALETTES.includes(persisted?.palette) ? persisted.palette : current.palette,
        customPalette: normalizeCustomPalette(persisted?.customPalette),
        };
      },
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        state.initTheme();
        rememberTheme(state.themeMode === 'system' ? null : state.theme);
      },
    }
  )
);

// Temporary export themes never become the next launch theme.
useThemeStore.subscribe((state, previous) => {
  if ((state.theme !== previous.theme || state.themeMode !== previous.themeMode) && typeof document !== 'undefined') {
    rememberTheme(state.themeMode === 'system' ? null : state.theme);
  }
});
