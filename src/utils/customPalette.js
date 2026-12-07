// The Custom palette: the person's own desk colours, per theme. Three seeds (background, text,
// accent) derive the sixteen desk tokens; any token can be set over the derivation (`over`).
// Custody and status colours (vault, server, only copy, success, warning, danger) are never
// part of it: they keep their meaning in every palette.
//
// Shape (themeStore `customPalette`, the phone's `customPalette` pref):
//   { dark: { seed: { bg, text, accent }, over: { <token>: '#rrggbb' } }, light: { ... } }
//
// Applied as one <style id="mv-custom-palette"> scoped to [data-palette="custom"], so it does
// nothing while another palette is picked and the swatch previews (a span with data-palette) and
// both theme variants draw it. `getEmailColors` / `getChatLinkColors` (mailChrome.js) read the
// colours last applied here.

export const DESK_TOKENS = Object.freeze([
  'bg', 'surface', 'surface-hover', 'border', 'border-strong', 'input-bg', 'text', 'text-muted',
  'accent', 'accent-text', 'accent-fill', 'accent-hover', 'accent-tint', 'text-on-tint', 'row-selected', 'row-related',
]);
export const SEED_KEYS = Object.freeze(['bg', 'text', 'accent']);
export const MODES = Object.freeze(['dark', 'light']);

export const DEFAULT_CUSTOM_PALETTE = Object.freeze({
  dark: Object.freeze({ seed: Object.freeze({ bg: '#161616', text: '#e9e9e6', accent: '#8c8c84' }), over: Object.freeze({}) }),
  light: Object.freeze({ seed: Object.freeze({ bg: '#f2f2f0', text: '#202020', accent: '#6b6b66' }), over: Object.freeze({}) }),
});

// The custody colours an accent must stay clear of (tokens.css), per theme.
const CUSTODY = { dark: { vault: '#10b981', server: '#3b82f6' }, light: { vault: '#065f46', server: '#1d4ed8' } };
// The Four Roles floor (paletteSeparation.test.js): below it an accent reads as a custody colour.
const CUSTODY_FLOOR = 5.5;

// ── colour maths (WCAG contrast; CIEDE2000 for the custody warning) ──
const channels = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = rgb => `#${rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
export const mix = (a, b, t) => { const A = channels(a); const B = channels(b); return toHex(A.map((v, i) => v + (B[i] - v) * t)); };
const linear = v => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export const luminance = hex => { const [r, g, b] = channels(hex).map(linear); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const x = luminance(a); const y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
function lab(hex) {
  const [r, g, b] = channels(hex).map(linear);
  const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f((r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047);
  const fy = f(r * 0.2126729 + g * 0.7151522 + b * 0.072175);
  const fz = f((r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
const rad = d => (d * Math.PI) / 180;
const deg = r => (r * 180) / Math.PI;
/** CIEDE2000, the distance the custody floor is measured in (paletteSeparation.test.js). */
export function deltaE2000(hexA, hexB) {
  const [L1, a1, b1] = lab(hexA);
  const [L2, a2, b2] = lab(hexB);
  const meanC = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const G = 0.5 * (1 - Math.sqrt(meanC ** 7 / (meanC ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1 = Math.hypot(a1p, b1);
  const C2 = Math.hypot(a2p, b2);
  const h1 = (deg(Math.atan2(b1, a1p)) + 360) % 360;
  const h2 = (deg(Math.atan2(b2, a2p)) + 360) % 360;
  const dL = L2 - L1;
  const dC = C2 - C1;
  let dh = 0;
  if (C1 * C2) {
    dh = h2 - h1;
    if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
  }
  const dH = 2 * Math.sqrt(C1 * C2) * Math.sin(rad(dh / 2));
  const meanL = (L1 + L2) / 2;
  const meanCp = (C1 + C2) / 2;
  let meanH = h1 + h2;
  if (C1 * C2) meanH = Math.abs(h1 - h2) <= 180 ? meanH / 2 : (meanH < 360 ? (meanH + 360) / 2 : (meanH - 360) / 2);
  const T = 1 - 0.17 * Math.cos(rad(meanH - 30)) + 0.24 * Math.cos(rad(2 * meanH)) + 0.32 * Math.cos(rad(3 * meanH + 6)) - 0.2 * Math.cos(rad(4 * meanH - 63));
  const theta = 30 * Math.exp(-(((meanH - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(meanCp ** 7 / (meanCp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (meanL - 50) ** 2) / Math.sqrt(20 + (meanL - 50) ** 2);
  const Sc = 1 + 0.045 * meanCp;
  const Sh = 1 + 0.015 * meanCp * T;
  const Rt = -Math.sin(rad(2 * theta)) * Rc;
  return Math.sqrt((dL / Sl) ** 2 + (dC / Sc) ** 2 + (dH / Sh) ** 2 + Rt * (dC / Sc) * (dH / Sh));
}

/** `#rrggbb` from three or six hex digits, with or without `#`; null for anything else. */
export function normalizeHex(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1].toLowerCase();
  return `#${h.length === 3 ? h.split('').map(c => c + c).join('') : h}`;
}

/** `color` moved toward `target` in small steps until it reaches `min` contrast with `ref`. */
function toward(color, target, min, ref) {
  let out = color;
  for (let t = 0; contrast(out, ref) < min && t < 1;) {
    t = Math.min(1, t + 0.04);
    out = mix(color, target, t);
  }
  return out;
}

/**
 * The sixteen desk tokens from three seeds (missing or broken seeds take `mode`'s default).
 * Dark or light is read off the background. Text, muted text, accent text and the button label
 * are pushed toward text (or black) until they hold 4.5:1, borders 3:1.
 */
export function derivePalette(seed = {}, mode = 'dark') {
  const fallback = DEFAULT_CUSTOM_PALETTE[mode === 'light' ? 'light' : 'dark'].seed;
  const bg = normalizeHex(seed?.bg) || fallback.bg;
  const text = normalizeHex(seed?.text) || fallback.text;
  const accent = normalizeHex(seed?.accent) || fallback.accent;
  const dark = luminance(bg) < 0.2;
  const surface = dark ? mix(bg, text, 0.04) : mix(bg, '#ffffff', 0.7);
  const o = {
    bg, surface, 'surface-hover': mix(surface, text, 0.07), border: mix(surface, text, 0.13),
    'border-strong': toward(mix(surface, text, 0.4), text, 3, surface),
    'input-bg': dark ? mix(bg, text, 0.015) : surface, text,
    'text-muted': toward(mix(text, surface, 0.38), text, 4.5, mix(surface, text, 0.15)),
    accent: toward(accent, dark ? '#ffffff' : '#000000', 3, surface),
  };
  o['accent-text'] = toward(accent, text, 4.5, surface);
  o['accent-fill'] = toward(accent, '#000000', 4.6, '#ffffff');
  o['accent-hover'] = mix(o['accent-fill'], dark ? '#ffffff' : '#000000', 0.1);
  if (contrast('#ffffff', o['accent-hover']) < 4.5) o['accent-hover'] = mix(o['accent-fill'], '#000000', 0.1);
  o['accent-tint'] = mix(surface, accent, dark ? 0.18 : 0.16);
  o['text-on-tint'] = toward(mix(text, o['accent-tint'], 0.15), text, 4.5, o['accent-tint']);
  o['row-selected'] = mix(surface, text, dark ? 0.12 : 0.11);
  o['row-related'] = mix(surface, text, 0.06);
  return Object.fromEntries(DESK_TOKENS.map(key => [key, o[key]]));
}

function normalizeEntry(value, mode) {
  const fallback = DEFAULT_CUSTOM_PALETTE[mode];
  const entry = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const seedIn = entry.seed && typeof entry.seed === 'object' ? entry.seed : {};
  const overIn = entry.over && typeof entry.over === 'object' && !Array.isArray(entry.over) ? entry.over : {};
  const seed = Object.fromEntries(SEED_KEYS.map(key => [key, normalizeHex(seedIn[key]) || fallback.seed[key]]));
  const over = Object.fromEntries(DESK_TOKENS.filter(key => normalizeHex(overIn[key])).map(key => [key, normalizeHex(overIn[key])]));
  return { seed, over };
}

/** A custom palette as stored: both themes, valid codes only, unknown keys dropped. */
export function normalizeCustomPalette(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { dark: normalizeEntry(v.dark, 'dark'), light: normalizeEntry(v.light, 'light') };
}

/** One theme's desk tokens: the derivation with the person's own picks over it. */
export function customTokens(custom, mode) {
  const entry = normalizeCustomPalette(custom)[mode === 'light' ? 'light' : 'dark'];
  return { ...derivePalette(entry.seed, mode), ...entry.over };
}

/**
 * What is worth a warning (never a block): `text` and `muted` under 4.5:1 on the surface, the
 * white `button` label under 4.5:1 on the fill, an accent that reads as `vault` or `server`.
 */
export function customWarnings(tokens, mode) {
  const custody = CUSTODY[mode === 'light' ? 'light' : 'dark'];
  const out = [];
  if (contrast(tokens.text, tokens.surface) < 4.5) out.push('text');
  if (contrast(tokens['text-muted'], tokens.surface) < 4.5) out.push('muted');
  if (contrast('#ffffff', tokens['accent-fill']) < 4.5) out.push('button');
  if (deltaE2000(tokens.accent, custody.vault) < CUSTODY_FLOOR) out.push('vault');
  if (deltaE2000(tokens.accent, custody.server) < CUSTODY_FLOOR) out.push('server');
  return out;
}

// A colour in pasted text: `#` and 3 or 6 digits, or a bare 3 or 6 that holds a digit (so words
// such as "bad" or "facade" are not colours).
const HEX_IN_TEXT = /(?:#([0-9a-f]{6}|[0-9a-f]{3})|\b((?=[0-9a-f]*\d)(?:[0-9a-f]{6}|[0-9a-f]{3})))(?![0-9a-f])/gi;
const NAMED = /(?:--mail-)?([a-z][a-z-]*)\s*[:=]\s*#?([0-9a-f]{6}|[0-9a-f]{3})(?![0-9a-f])/gi;

/**
 * `entry` (one theme's `{ seed, over }`) with pasted text applied, or null when it holds no usable
 * colour. Named lines or a CSS dump (`surface: #1d1d1d`, `--mail-bg: #111;`) set those tokens
 * (and the seed of the same name); else up to three codes are background, text and accent (the
 * advanced colours cleared), and more are the sixteen tokens in order.
 */
export function applyPaste(entry, text) {
  const source = String(text || '');
  const base = { seed: { ...(entry?.seed || {}) }, over: { ...(entry?.over || {}) } };
  const named = [...source.matchAll(NAMED)]
    .map(m => [m[1].toLowerCase(), normalizeHex(m[2])])
    .filter(([key, value]) => DESK_TOKENS.includes(key) && value);
  if (named.length) {
    for (const [key, value] of named) {
      if (SEED_KEYS.includes(key)) base.seed[key] = value;
      base.over[key] = value;
    }
    return base;
  }
  const list = [...source.matchAll(HEX_IN_TEXT)].map(m => normalizeHex(m[1] || m[2])).filter(Boolean);
  if (!list.length) return null;
  if (list.length <= 3) {
    list.forEach((value, i) => { base.seed[SEED_KEYS[i]] = value; });
    base.over = {};
    return base;
  }
  DESK_TOKENS.forEach((key, i) => { if (list[i]) base.over[key] = list[i]; });
  return base;
}

/** One theme's colours as the "Copy as hex list" text: `token: #hex`, one per line. */
export const hexList = tokens => DESK_TOKENS.map(key => `${key}: ${tokens[key]}`).join('\n');

/** What the chat bubbles and charts take from a theme's tokens. */
function extras(t, mode) {
  const dark = mode === 'dark';
  return {
    chat: {
      'sent-bg': t['accent-fill'], 'received-bg': dark ? t['surface-hover'] : t.surface,
      'received-text': t.text, 'received-border': t.border,
    },
    insights: dark
      ? { zero: mix(t.surface, t.text, 0.07), 'level-1': mix(t.surface, t['accent-text'], 0.18), 'level-2': mix(t.surface, t['accent-text'], 0.38),
        'level-3': mix(t.surface, t['accent-text'], 0.65), 'level-4': t['accent-text'], 'on-bubble': contrast(t.bg, t['accent-text']) >= 4.5 ? t.bg : '#000000' }
      : { zero: mix(t.surface, t.text, 0.08), 'level-1': mix(t.surface, t['accent-fill'], 0.18), 'level-2': mix(t.surface, t['accent-fill'], 0.4),
        'level-3': mix(t.surface, t['accent-fill'], 0.72), 'level-4': t['accent-fill'], 'on-bubble': '#ffffff' },
  };
}

/** The stylesheet that draws a custom palette, both themes, scoped to `[data-palette="custom"]`. */
export function customPaletteCss(custom) {
  const rules = [];
  const darkTokens = customTokens(custom, 'dark');
  for (const mode of MODES) {
    const t = customTokens(custom, mode);
    const { chat, insights } = extras(t, mode);
    const sel = `[data-theme="${mode}"][data-palette="custom"]`;
    rules.push(`${sel} {\n${DESK_TOKENS.map(k => `  --mail-${k}: ${t[k]};`).join('\n')}\n${Object.entries(chat).map(([k, v]) => `  --chat-${k}: ${v};`).join('\n')}\n}`);
    rules.push(`${sel} .insights-chart {\n${Object.entries(insights).map(([k, v]) => `  --insights-${k}: ${v};`).join('\n')}\n}`);
  }
  // The phone's own colours (mobile.css): swipe fill, and the toast's action on its dark toast.
  rules.push(`:root[data-palette="custom"] { --mv-swipe-read: ${darkTokens['accent-fill']}; }`);
  rules.push(`:root[data-theme="light"][data-palette="custom"] { --mv-toast-action: ${mix(darkTokens['accent-text'], '#ffffff', 0.3)}; }`);
  return `${rules.join('\n')}\n`;
}

// The colours last applied, for the email frame and chat links (mailChrome.js).
let current = normalizeCustomPalette(null);

/** Writes (or rewrites) the custom palette's stylesheet into `doc` and remembers its colours. */
export function applyCustomPalette(custom, doc = typeof document !== 'undefined' ? document : null) {
  current = normalizeCustomPalette(custom);
  if (!doc?.head) return;
  let style = doc.getElementById('mv-custom-palette');
  if (!style) {
    style = doc.createElement('style');
    style.id = 'mv-custom-palette';
    doc.head.appendChild(style);
  }
  const css = customPaletteCss(current);
  if (style.textContent !== css) style.textContent = css;
}

/** The dark email colours of the custom palette last applied. */
export function customEmailColors() {
  const t = customTokens(current, 'dark');
  return { background: t.bg, text: t.text };
}

/** Chat links on the custom palette's bubbles: readable on the fill (sent) and the received bubble. */
export function customChatLinks(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  const t = customTokens(current, mode);
  const { chat } = extras(t, mode);
  const sent = [mix(t['accent-text'], '#ffffff', 0.5), '#ffffff'].find(c => contrast(c, chat['sent-bg']) >= 4.5) || '#ffffff';
  const received = contrast(t['accent-text'], chat['received-bg']) >= 4.5 ? t['accent-text'] : t.text;
  return { sent, received };
}
