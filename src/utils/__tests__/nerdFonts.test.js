import { describe, expect, it } from 'vitest';
import { NERD_FONTS, findNerdFont, nerdFamilyOf, nerdFontId, searchNerdFonts } from '../nerdFonts';
import { GOOGLE_FONTS } from '../googleFonts';
import { APP_FONTS } from '../appFont';

describe('Nerd Fonts catalogue', () => {
  it('names every family as Nerd Fonts does, with its licence and a regular face', () => {
    expect(NERD_FONTS.length).toBeGreaterThanOrEqual(60);
    for (const font of NERD_FONTS) {
      expect(font.family).toMatch(/ Nerd Font$/);
      expect(['sans', 'serif', 'mono'], font.family).toContain(font.category);
      expect(font.license, font.family).toBeTruthy();
      expect(font.license, font.family).not.toMatch(/LicenseRef|RFN|-SA-/);
      expect(font.licenseFile.path, font.family).toBeTruthy();
      expect(font.files.map(file => file.weight), font.family).toContain(400);
    }
  });

  // One name is one download and one @font-face, whichever list it came from.
  it('shares no family with the bundled or Google fonts', () => {
    const others = new Set([...APP_FONTS, ...GOOGLE_FONTS].map(font => font.family));
    expect(NERD_FONTS.filter(font => others.has(font.family))).toEqual([]);
  });

  it('finds a family by its exact name, as an id', () => {
    expect(findNerdFont('Hack Nerd Font')?.license).toBe('Bitstream-Vera AND MIT');
    expect(findNerdFont('Hack')).toBeNull();
    expect(nerdFontId('Hack Nerd Font')).toBe('nerd:Hack Nerd Font');
    expect(nerdFamilyOf('nerd:Hack Nerd Font')).toBe('Hack Nerd Font');
    expect(nerdFamilyOf('google:Lora')).toBeNull();
    expect(nerdFamilyOf(undefined)).toBeNull();
  });

  it('searches the patched name and the font it is made from', () => {
    expect(searchNerdFonts('cascadia').map(font => font.family)).toEqual(['CaskaydiaCove Nerd Font']);
    expect(searchNerdFonts('jetbrains').map(font => font.family)).toEqual(['JetBrainsMono Nerd Font', 'JetBrainsMonoNL Nerd Font']);
    expect(searchNerdFonts('  ').length).toBe(NERD_FONTS.length);
  });
});
