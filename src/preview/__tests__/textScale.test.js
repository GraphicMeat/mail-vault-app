// @vitest-environment node
import { readFileSync } from 'node:fs';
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

// iOS zooms the page into a focused field under 16px, whatever sheet it came from and whatever the
// text size: Settings > Fields slid its Close button off the screen.
it('keeps every field at 16px or more, at any text size', async () => {
  const { root } = await postcss(phoneConfig.css.postcss.plugins).process(readFileSync('src/preview/phone.css', 'utf8'), { from: undefined });
  const sizes = {};
  root.walkRules((rule) => {
    if (!rule.selector.startsWith('html[data-shell=mobile] :is(input')) return;
    rule.walkDecls('font-size', (d) => { for (const f of ['input', 'textarea', 'select']) if (rule.selector.includes(f)) sizes[f] = [d.value.toLowerCase(), d.important]; });
  });
  const kept = ['max(1rem, 16px)', true];
  expect(sizes).toEqual({ input: kept, textarea: kept, select: kept });
});
