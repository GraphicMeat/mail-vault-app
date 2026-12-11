// The tab bar takes the theme's accent: the open tab is an accent pill, a hovered tab an accent wash,
// in every palette and in light and dark, so the bar never falls back to a grey of its own.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/styles/controls.css', 'utf8');
const rule = (selector) => {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('}', start));
};

describe('tab bar colours come from the theme accent', () => {
  it('the open tab is drawn in the accent: its tint, its text colour, an accent ring', () => {
    const open = rule('.tab-bar-tab[aria-selected="true"]');
    expect(open).toMatch(/background:[^;]*var\(--mail-accent/);
    expect(open).toMatch(/color:\s*var\(--mail-accent-text\)/);
    expect(open).toMatch(/box-shadow:[^;]*var\(--mail-accent/);
  });

  it('light theme keeps the accent too (no plain surface pill)', () => {
    const light = css.indexOf('[data-theme="light"] .tab-bar-tab[aria-selected="true"]');
    if (light > -1) expect(css.slice(light, css.indexOf('}', light))).toMatch(/var\(--mail-accent/);
  });

  it('a hovered tab gets an accent wash, not only a brighter label', () => {
    expect(rule('.tab-bar-tab:hover:not(:disabled):not([aria-selected="true"])')).toMatch(/background[^;]*var\(--mail-accent/);
    // Hovering the open tab never paints over its accent pill.
    expect(css).not.toMatch(/\.tab-bar-tab:hover:not\(:disabled\)\s*\{/);
  });
});
