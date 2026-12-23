// ── appFont — the app's UI font and text size (Settings > Appearance > Text) ──
//
// Every bundled family is SIL OFL 1.1, self-hosted in styles/fonts.css with
// its license under public/licenses/fonts/. `system` bundles nothing.
//
// `appFont` may also be `google:<Family>` or `nerd:<Family>`, a catalogue
// family the daemon downloads once (utils/downloadableFonts.js, services/fontService.js). Until its
// faces are loaded in a window, that window draws the stack's fallback.
//
// Or `local:<Family>`, a family installed on this computer
// (components/settings/LocalFontPicker.jsx), drawn by its name. It is kept
// unchecked: on a computer without it the stack's fallback draws.

import { downloadedFamilyOf, downloadedFontStack } from './downloadableFonts';
import { loadFontFaces } from '../services/fontService';

export const APP_FONTS = [
  { id: 'system' },
  { id: 'instrument-sans', family: 'Instrument Sans' },
  { id: 'inter', family: 'Inter' },
  { id: 'atkinson', family: 'Atkinson Hyperlegible Next' },
  { id: 'ibm-plex-sans', family: 'IBM Plex Sans' },
  { id: 'source-sans', family: 'Source Sans 3' },
  { id: 'jetbrains-mono', family: 'JetBrains Mono', mono: true },
  { id: 'fira-code', family: 'Fira Code', mono: true },
  { id: 'ibm-plex-mono', family: 'IBM Plex Mono', mono: true },
];
export const DEFAULT_APP_FONT = 'instrument-sans';
export const TEXT_SCALES = [0.9, 1, 1.1, 1.25, 1.5];

const SYSTEM_STACK = "system-ui, -apple-system, 'Segoe UI', Roboto, Ubuntu, sans-serif";

const LOCAL_PREFIX = 'local:';
export const localFontId = family => `${LOCAL_PREFIX}${family}`;
/** The family a `local:` id names; `null` for any other id or a name no font has. */
export function localFamilyOf(id) {
  if (typeof id !== 'string' || !id.startsWith(LOCAL_PREFIX)) return null;
  const family = id.slice(LOCAL_PREFIX.length);
  return family.trim() && family.length <= 200 && !/\p{Cc}/u.test(family) ? family : null;
}

export const normalizeAppFont = id => (localFamilyOf(id) || APP_FONTS.some(font => font.id === id) || downloadedFamilyOf(id)
  ? id : DEFAULT_APP_FONT);
export const normalizeTextScale = value => TEXT_SCALES.includes(Number(value)) ? Number(value) : 1;

export function fontStack(id) {
  const local = localFamilyOf(id);
  if (local) return `'${local.replace(/['\\]/g, '\\$&')}', system-ui, sans-serif`;
  const downloaded = downloadedFamilyOf(id);
  if (downloaded) return downloadedFontStack(downloaded);
  const font = APP_FONTS.find(entry => entry.id === normalizeAppFont(id));
  if (!font.family) return SYSTEM_STACK;
  return `'${font.family}', ${font.mono ? 'ui-monospace, monospace' : 'system-ui, sans-serif'}`;
}

// body, .email-content and Tailwind's font-display read this.
// A downloaded font's faces are registered in this window (never rejects); the
// fallback draws meanwhile, and for good if the family is not downloaded.
export function applyAppFont(id) {
  document.documentElement.style.setProperty('--app-font', fontStack(id));
  const downloaded = downloadedFamilyOf(id);
  if (downloaded) void loadFontFaces(downloaded);
}

// Native webview zoom, not a root font-size: the CSS mixes rem with ~250 px
// sizes, so only zoom scales the whole UI evenly. The shell owns the zoom
// (src-tauri/src/zoom.rs): this size is the base of every window, the reading
// pop-out included, under each window's own Cmd/Ctrl +/- step. Web preview/tests: no-op.
export async function applyTextScale(value) {
  if (!window.__TAURI__) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_text_scale', { scale: normalizeTextScale(value) });
  } catch (error) {
    console.warn('[appFont] zoom failed:', error);
  }
}

// Every window runs this once (main.jsx). The font applies at once (the
// default is right until hydration says otherwise); the zoom waits for the
// saved size, or every launch would visibly jump from 100% to it.
export function watchTextAppearance(store) {
  let font;
  let scale = 1; // a fresh webview is at 100%: nothing to send for the default
  const hydrated = () => store.persist?.hasHydrated?.() ?? true;
  const apply = ({ appFont, textScale }, zoom) => {
    if (appFont !== font) applyAppFont(font = appFont);
    if (zoom && textScale !== scale) void applyTextScale(scale = textScale);
  };
  apply(store.getState(), hydrated());
  store.persist?.onFinishHydration?.(state => apply(state, true));
  return store.subscribe(state => apply(state, hydrated()));
}
