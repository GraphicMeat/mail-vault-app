// The keyboard's focus ring is an outline, drawn with the corners of the element it is on: a text
// button that sets none (Cancel beside a rounded Delete) got a square one.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readStyleSheet } from './readStyleSheet.js';

const css = readStyleSheet(new URL('../index.css', import.meta.url)).replace(/\/\*[\s\S]*?\*\//g, '');
const workspace = readFileSync(new URL('../../ui/mail/workspace.css', import.meta.url), 'utf8');

describe('the focus ring', () => {
  it('has round corners on a control that gives itself none, and leaves the others alone', () => {
    // `:where` weighs nothing: any radius a control sets wins over it.
    const [, selector, body] = css.match(/\n(:where\([^{}]*focus-visible[^{}]*)\{([^}]*)\}/) || [];
    expect(body).toMatch(/border-radius:\s*[4-9]px/);
    expect(selector.trim()).toMatch(/^:where\(.*\)$/s);
    for (const control of ['button', '[role="button"]', 'a', ':focus-visible', '[data-focus-visible]']) expect(selector).toContain(control);
  });

  it('gives every button at the foot of a sheet the corners of its main one', () => {
    const rule = (name) => workspace.match(new RegExp(`\\n${name.replace(/[.>]/g, '\\$&')} \\{([^}]*)\\}`))[1];
    expect(rule('.desk-sheet-page > footer > button')).toMatch(/border-radius: 13px/);
    expect(rule('.desk-sheet-page > footer > button.desk-primary')).not.toMatch(/border-radius/);
  });
});
