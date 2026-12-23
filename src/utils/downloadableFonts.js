// The families the daemon can download, of either provider, and their app font ids. A family name
// is in one catalogue only (nerdFonts.test.js), so the name alone says which.

import { UI_FALLBACK, findGoogleFont, googleFamilyOf, googleFontId } from './googleFonts';
import { findNerdFont, nerdFamilyOf, nerdFontId } from './nerdFonts';

export const findDownloadableFont = family => findGoogleFont(family) || findNerdFont(family);
export const downloadedFontId = family => (findNerdFont(family) ? nerdFontId(family) : googleFontId(family));

/** The family a `google:` or `nerd:` id names, if that provider has it; else `null`. */
export const downloadedFamilyOf = id => (findGoogleFont(googleFamilyOf(id)) || findNerdFont(nerdFamilyOf(id)))?.family ?? null;

/** The app's UI stack for a family; `drawnAs`: the name its faces are registered under. */
export function downloadedFontStack(family, drawnAs = family) {
  const font = findDownloadableFont(family);
  return font ? `'${drawnAs}', ${UI_FALLBACK[font.category]}` : '';
}
