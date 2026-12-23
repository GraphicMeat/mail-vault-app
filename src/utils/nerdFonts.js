// ── nerdFonts — the Nerd Fonts catalogue: coding fonts with thousands of icons added ──
//
// data/nerdFonts.json (scripts/gen-nerd-fonts.mjs) is bundled and is the file the daemon checks
// every download against, so browsing needs no network. For the app's own text only: a mail or a
// signature never fetches one.

import catalogue from '../data/nerdFonts.json';

export const NERD_FONTS = catalogue.families;
const PREFIX = 'nerd:';

export const findNerdFont = family => NERD_FONTS.find(font => font.family === family) || null;
export const nerdFontId = family => `${PREFIX}${family}`;
export const nerdFamilyOf = id => (typeof id === 'string' && id.startsWith(PREFIX) ? id.slice(PREFIX.length) : null);

/** By the family's name or the font it is made from, whose name it may not carry ("Cascadia" is CaskaydiaCove). */
export function searchNerdFonts(query = '') {
  const needle = query.trim().toLowerCase();
  return NERD_FONTS.filter(font => `${font.family}\n${font.original}`.toLowerCase().includes(needle));
}
