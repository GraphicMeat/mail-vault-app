// @vitest-environment node
import { expect, it } from 'vitest';
import postcss from 'postcss';
import { phoneConfig } from '../../../vite.mobile.config.js';

// "Text size" is the root font size on the phone (preview/phone.js). Text sized in px kept its
// size at 150%, so half the app grew and half did not.
it('sizes all phone text by the root font size', async () => {
  const css = async (source) => (await postcss(phoneConfig.css.postcss.plugins).process(source, { from: undefined })).css;
  expect(await css('.a{font-size:13px;line-height:20px;width:20px}')).toBe('.a{font-size:0.8125rem;line-height:1.25rem;width:20px}');
  expect(await css('.a{font-size:max(16px,1em)}')).toBe('.a{font-size:max(1rem,1em)}');
  expect(await css('html{font-size:16px}')).toBe('html{font-size:16px}');
});
