// A phone keeps :hover on what was tapped last. Every hover look is built inside (hover: hover);
// a hover that reveals a control stays, since a tap is then the only way to see it.
import postcss from 'postcss';
import { expect, it } from 'vitest';
import { hoverNeedsAPointer } from '../../../postcss.config.js';

const build = async (css) => (await postcss([hoverNeedsAPointer()]).process(css, { from: undefined })).css.replace(/\s+/g, ' ').replace(/\{(?! )/g, '{ ').replace(/\}(?=\S)/g, '} ').trim();

it('keeps a hover colour for a device that hovers', async () => {
  expect(await build('.a:hover { background: red }')).toBe('@media (hover: hover) { .a:hover { background: red } }');
});

it('leaves the other selectors of the rule for everyone, in their place', async () => {
  expect(await build('.a:hover, .a:focus { color: red } .b { color: blue }'))
    .toBe('.a:focus { color: red } @media (hover: hover) { .a:hover { color: red } } .b { color: blue }');
});

it('leaves a hover that reveals a control, and one already guarded', async () => {
  for (const css of ['.a:hover .b { opacity: 1 }', '.a:hover .b { visibility: visible }', '@media (hover: hover) { .a:hover { color: red } }']) {
    expect(await build(css)).toBe(css);
  }
});
