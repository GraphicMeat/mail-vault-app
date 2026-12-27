// Every element's transition-property is `all`, so any duration set on `*` makes every element
// transition every style change. That froze an iPad with Reduce Motion for 6 s opening compose.
import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { expect, it } from 'vitest';

it('Reduce Motion turns transitions off, never gives every element a short one', () => {
  const found = [];
  postcss.parse(readFileSync('src/styles/app-main.css', 'utf8')).walkAtRules('media', (media) => {
    if (!media.params.includes('prefers-reduced-motion: reduce')) return;
    media.walkRules((rule) => {
      if (rule.selectors.includes('*')) rule.walkDecls(/^transition/, (d) => { found.push(`${d.prop}: ${d.value}`); });
    });
  });
  expect(found).toEqual(['transition: none']);
});
