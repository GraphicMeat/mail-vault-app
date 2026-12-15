import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readStyleSheet } from '../../styles/__tests__/readStyleSheet.js';
import { contrast, deltaE, hue, tokens } from './colorMath';

const css = readStyleSheet(new URL('../../styles/index.css', import.meta.url));
const charts = readFileSync(new URL('../../styles/insights-charts.css', import.meta.url), 'utf8');

// The Four Roles Rule: the live-thing accent must never read as a custody
// colour. Floors are the thinnest margin the shipped palettes already keep
// (indigo light, 5.8 on tints), so a new palette cannot crowd vault or server.
const FLOOR = 5.5;

for (const mode of ['dark', 'light']) {
  for (const palette of ['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'blue']) {
    describe(`${mode} ${palette}`, () => {
      const base = tokens(css, `[data-theme="${mode}"] {`);
      const own = palette === 'indigo' ? {} : tokens(css, `[data-theme="${mode}"][data-palette="${palette}"] {`);
      const t = { ...base, ...own };
      it('keeps accent ink and tint clear of vault and server', () => {
        for (const token of ['accent', 'accent-text']) {
          for (const custody of ['local', 'server']) {
            expect(deltaE(t[token], t[custody]), `${token} vs ${custody}`).toBeGreaterThanOrEqual(FLOOR);
          }
        }
        for (const [custody, tint] of [['local', 'local-tint'], ['server', 'server-tint']]) {
          expect(deltaE(t['accent-tint'], t[tint]), `accent-tint vs ${custody}-tint`).toBeGreaterThanOrEqual(FLOOR);
        }
      });
    });
  }
}

describe('teal palette', () => {
  it('is teal, not green or blue, so it sits between the two custody hues', () => {
    for (const mode of ['dark', 'light']) {
      const t = tokens(css, `[data-theme="${mode}"][data-palette="teal"] {`);
      for (const token of ['accent', 'accent-text', 'accent-fill']) {
        expect(hue(t[token]), `${mode} ${token}`).toBeGreaterThanOrEqual(180);
        expect(hue(t[token]), `${mode} ${token}`).toBeLessThanOrEqual(200);
      }
    }
  });

  it('recolors the Insights ramp so charts do not stay purple', () => {
    for (const mode of ['dark', 'light']) {
      const rule = tokens(charts, `[data-theme="${mode}"][data-palette="teal"] .insights-chart {`, 'insights');
      for (const level of ['level-1', 'level-2', 'level-3', 'level-4']) {
        expect(hue(rule[level]), `${mode} ${level}`).toBeGreaterThanOrEqual(175);
        expect(hue(rule[level]), `${mode} ${level}`).toBeLessThanOrEqual(205);
      }
      expect(rule.zero).toBeTruthy();
    }
  });
});

// The muted palettes (Mono, Slate, Stone, Sage, Clay): the approved values, charts that follow
// their accent instead of staying indigo, and chat bubbles readable on their own fills.
const APPROVED = {
  mono: { dark: { bg: '#111111', 'accent-fill': '#4d4d4d', text: '#ececec' }, light: { bg: '#f3f3f3', 'accent-fill': '#3d3d3d', text: '#1d1d1d' } },
  slate: { dark: { bg: '#101317', 'accent-fill': '#4a5668', text: '#e6e9ee' }, light: { bg: '#f1f3f5', 'accent-fill': '#465260', text: '#1e242c' } },
  stone: { dark: { bg: '#141311', 'accent-fill': '#635848', text: '#ece8e2' }, light: { bg: '#f3f1ed', 'accent-fill': '#5d5143', text: '#2a2622' } },
  sage: { dark: { bg: '#121411', 'accent-fill': '#555e48', text: '#e7ebe4' }, light: { bg: '#f2f3ef', 'accent-fill': '#4f5741', text: '#232820' } },
  clay: { dark: { bg: '#151312', 'accent-fill': '#734f42', text: '#eee7e4' }, light: { bg: '#f5f1ef', 'accent-fill': '#734f42', text: '#2c2321' } },
};
const indigoRamp = mode => tokens(charts, mode === 'dark' ? '.insights-chart {' : '[data-theme="light"] .insights-chart {', 'insights');

for (const [palette, modes] of Object.entries(APPROVED)) {
  describe(`${palette} palette`, () => {
    for (const mode of ['dark', 'light']) {
      it(`${mode}: carries the approved desk values and all sixteen desk tokens`, () => {
        const own = tokens(css, `[data-theme="${mode}"][data-palette="${palette}"] {`);
        expect(own).toMatchObject(modes[mode]);
        expect(Object.keys(own).length).toBeGreaterThanOrEqual(16);
      });
      it(`${mode}: recolors the Insights ramp and keeps bubble labels readable`, () => {
        const rule = tokens(charts, `[data-theme="${mode}"][data-palette="${palette}"] .insights-chart {`, 'insights');
        for (const level of ['zero', 'level-1', 'level-2', 'level-3', 'level-4', 'on-bubble']) expect(rule[level], level).toBeTruthy();
        expect(rule['level-4']).not.toBe(indigoRamp(mode)['level-4']);
        expect(contrast(rule['level-4'], rule['on-bubble'])).toBeGreaterThanOrEqual(4.5);
      });
    }
  });
}
