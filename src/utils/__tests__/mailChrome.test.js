import { describe, expect, it } from 'vitest';
import { getEmailColors, getChatLinkColors, neutralText } from '../mailChrome';
import { darkReaderOptions } from '../darkReaderInject';

function injectedOptions(palette) {
  return darkReaderOptions({ palette });
}
describe('email reader palette', () => {
  for (const palette of ['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'blue']) {
    it(`keeps HTML and plain text neutral in dark ${palette}`, () => {
      const colors = getEmailColors('dark', palette);
      expect(colors).toEqual({ background: '#1c1c1e', text: '#efefef' });
      expect(injectedOptions(palette)).toMatchObject({ darkSchemeBackgroundColor: colors.background, darkSchemeTextColor: neutralText(colors.text), contrast: 100, brightness: 100 });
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
