import { describe, expect, it } from 'vitest';
import { readStyleSheet } from '../../styles/__tests__/readStyleSheet.js';
import { getEmailColors, getChatLinkColors } from '../mailChrome';
import { getDarkReaderInlineScripts } from '../darkReaderInject';

const css = readStyleSheet(new URL('../../styles/index.css', import.meta.url));
function injectedOptions(palette) {
  const script = getDarkReaderInlineScripts({ palette });
  return JSON.parse(script.match(/window\.DarkReader\.enable\((\{.*?\})\);/)[1]);
}
describe('email palette matches the app', () => {
  for (const palette of ['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'blue']) {
    it(`uses ${palette}'s actual dark background and text for both HTML and plain text`, () => {
      const selector = palette === 'indigo' ? '[data-theme="dark"] {' : `[data-theme="dark"][data-palette="${palette}"] {`;
      const tokens = css.slice(css.indexOf(selector)).split('}')[0];
      const colors = getEmailColors('dark', palette);
      expect(colors.background).toBe(tokens.match(/--mail-bg:\s*(#[\da-f]+)/)[1]);
      expect(colors.text).toBe(tokens.match(/--mail-text:\s*(#[\da-f]+)/)[1]);
      expect(injectedOptions(palette)).toMatchObject({ darkSchemeBackgroundColor: colors.background, darkSchemeTextColor: colors.text, contrast: 100, brightness: 100 });
      expect(injectedOptions(palette)).not.toHaveProperty('palette');
    });
  }
  it('keeps original light paper and handles older settings without a palette', () => {
    expect(getEmailColors('light', 'graphite')).toEqual({ background: '#ffffff', text: '#333333' });
    expect(getEmailColors('dark', 'unknown')).toEqual(getEmailColors('dark', 'indigo'));
  });
  it('leaves chat links as they were for indigo, graphite and unknown palettes', () => {
    for (const palette of ['indigo', 'graphite', 'unknown', undefined]) {
      for (const theme of ['dark', 'light']) expect(getChatLinkColors(palette, theme)).toEqual({ sent: '#c7d2fe', received: '#6366f1' });
    }
  });
});
