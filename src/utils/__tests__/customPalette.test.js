import { describe, expect, it } from 'vitest';
import { readStyleSheet } from '../../styles/__tests__/readStyleSheet.js';
import { contrast, deltaE, tokens } from './colorMath';
import {
  DEFAULT_CUSTOM_PALETTE, DESK_TOKENS, applyCustomPalette, applyPaste, customPaletteCss, customTokens, customWarnings,
  derivePalette, normalizeCustomPalette, normalizeHex,
} from '../customPalette';
import { PALETTE_TOKENS } from '../paletteTokens';
import { getChatLinkColors, getEmailColors } from '../mailChrome';

const css = readStyleSheet(new URL('../../styles/index.css', import.meta.url));

const SEEDS = [
  { bg: '#161616', text: '#e9e9e6', accent: '#8c8c84' },
  { bg: '#f2f2f0', text: '#202020', accent: '#6b6b66' },
  { bg: '#0b1020', text: '#f0f0f0', accent: '#ff5500' },
  { bg: '#ffffff', text: '#111111', accent: '#ffd400' },
  { bg: '#202830', text: '#dde3ea', accent: '#7fb3d5' },
  { bg: '#f7efe6', text: '#3a2a1e', accent: '#c96f3b' },
];

describe('derivePalette', () => {
  for (const seed of SEEDS) {
    it(`derives a full, readable desk set from ${seed.bg} / ${seed.text} / ${seed.accent}`, () => {
      const t = derivePalette(seed);
      expect(Object.keys(t).sort()).toEqual([...DESK_TOKENS].sort());
      for (const key of DESK_TOKENS) expect(t[key], key).toMatch(/^#[0-9a-f]{6}$/);
      expect(t.bg).toBe(seed.bg);
      expect(t.text).toBe(seed.text);
      expect(contrast(t.text, t.surface), 'text').toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['text-muted'], t.surface), 'muted').toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['accent-text'], t.surface), 'accent text').toBeGreaterThanOrEqual(4.5);
      expect(contrast('#ffffff', t['accent-fill']), 'button label').toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['border-strong'], t.surface), 'border').toBeGreaterThanOrEqual(3);
      expect(contrast(t['text-on-tint'], t['accent-tint']), 'on tint').toBeGreaterThanOrEqual(4.5);
    });
  }

  it('fills a missing seed from the mode default', () => {
    expect(derivePalette({}, 'light').bg).toBe(DEFAULT_CUSTOM_PALETTE.light.seed.bg);
    expect(derivePalette({ bg: 'nope' }, 'dark').bg).toBe(DEFAULT_CUSTOM_PALETTE.dark.seed.bg);
  });
});

describe('hex codes', () => {
  it('takes three or six digits, with or without #, and nothing else', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc');
    expect(normalizeHex('112233')).toBe('#112233');
    expect(normalizeHex(' #0a0B0c ')).toBe('#0a0b0c');
    for (const bad of ['#12345', '#1234567', 'red', '', null, '#ggg']) expect(normalizeHex(bad), String(bad)).toBeNull();
  });
});

describe('applyPaste', () => {
  const start = () => structuredClone(DEFAULT_CUSTOM_PALETTE.dark);

  it('reads three codes as background, text and accent, and clears the advanced colors', () => {
    const entry = { ...start(), over: { surface: '#222222' } };
    const out = applyPaste(entry, '#101010, #fafafa #ABC');
    expect(out.seed).toEqual({ bg: '#101010', text: '#fafafa', accent: '#aabbcc' });
    expect(out.over).toEqual({});
  });

  it('reads named lines, setting seeds and advanced colors by name', () => {
    const out = applyPaste(start(), 'surface: #1d1d1d\nborder: #333\naccent = #aabbcc\nunknown: #123456');
    expect(out.over).toMatchObject({ surface: '#1d1d1d', border: '#333333', accent: '#aabbcc' });
    expect(out.over).not.toHaveProperty('unknown');
    expect(out.seed.accent).toBe('#aabbcc');
  });

  it('reads a CSS dump of the app tokens', () => {
    const out = applyPaste(start(), ':root { --mail-bg: #111; --mail-text: #eeeeee; --mail-text-muted: #999999; }');
    expect(out.seed.bg).toBe('#111111');
    expect(out.seed.text).toBe('#eeeeee');
    expect(out.over['text-muted']).toBe('#999999');
  });

  it('reads a list of sixteen codes as every desk color in order', () => {
    const list = DESK_TOKENS.map((_, i) => `#${(i + 16).toString(16).padStart(2, '0').repeat(3)}`);
    const out = applyPaste(start(), list.join('\n'));
    expect(Object.keys(out.over)).toEqual(DESK_TOKENS);
    expect(out.over.bg).toBe(list[0]);
    expect(out.over['row-related']).toBe(list[15]);
  });

  it('ignores words and broken codes, and returns null when nothing is usable', () => {
    expect(applyPaste(start(), 'hello bad face cafe 12345 #12 #1234567')).toBeNull();
    expect(applyPaste(start(), '')).toBeNull();
  });
});

describe('warnings', () => {
  it('says nothing for a sound palette', () => {
    expect(customWarnings(derivePalette(SEEDS[0]), 'dark')).toEqual([]);
  });

  it('names low contrast and an accent that reads as a custody colour', () => {
    const t = { ...derivePalette(SEEDS[0]), text: '#1a1a1a', accent: '#10b981' };
    expect(customWarnings(t, 'dark')).toEqual(expect.arrayContaining(['text', 'vault']));
    const blue = { ...derivePalette(SEEDS[1]), accent: '#1d4ed8', 'accent-fill': '#dddddd' };
    expect(customWarnings(blue, 'light')).toEqual(expect.arrayContaining(['server', 'button']));
    expect(deltaE('#1d4ed8', '#1d4ed8')).toBe(0);
  });

  it('measures custody closeness as the palette floor does (CIEDE2000), not by plain Lab distance', () => {
    // A softened emerald: CIEDE2000 4.2 from Vault green, though plain Lab distance puts it at 11.
    const near = '#30b088';
    expect(deltaE(near, '#10b981')).toBeLessThan(5.5);
    expect(customWarnings({ ...derivePalette(SEEDS[0]), accent: near }, 'dark')).toContain('vault');
  });
});

describe('normalizeCustomPalette', () => {
  it('falls back to the defaults for anything not a custom palette', () => {
    for (const bad of [null, 'x', [], { dark: 'x' }]) expect(normalizeCustomPalette(bad)).toEqual(DEFAULT_CUSTOM_PALETTE);
  });

  it('keeps valid codes and drops unknown keys and bad values', () => {
    const out = normalizeCustomPalette({
      dark: { seed: { bg: '#123', text: 'white', accent: '#abcdef', extra: '#000000' }, over: { surface: '#222222', nope: '#000000', border: 'x' } },
    });
    expect(out.dark.seed).toEqual({ bg: '#112233', text: DEFAULT_CUSTOM_PALETTE.dark.seed.text, accent: '#abcdef' });
    expect(out.dark.over).toEqual({ surface: '#222222' });
    expect(out.light).toEqual(DEFAULT_CUSTOM_PALETTE.light);
  });
});

describe('applying a custom palette', () => {
  const custom = normalizeCustomPalette({ dark: { seed: { bg: '#202830', text: '#dde3ea', accent: '#7fb3d5' }, over: { border: '#445566' } } });

  it('scopes every token to the custom palette, for both themes, charts and chat included', () => {
    const sheet = customPaletteCss(custom);
    const dark = tokens(sheet, '[data-theme="dark"][data-palette="custom"] {');
    expect(dark.bg).toBe('#202830');
    expect(dark.border).toBe('#445566');
    expect(Object.keys(dark).length).toBeGreaterThanOrEqual(16);
    expect(tokens(sheet, '[data-theme="light"][data-palette="custom"] {').bg).toBe(DEFAULT_CUSTOM_PALETTE.light.seed.bg);
    expect(tokens(sheet, '[data-theme="dark"][data-palette="custom"] {', 'chat')['sent-bg']).toBe(customTokens(custom, 'dark')['accent-fill']);
    const ramp = tokens(sheet, '[data-theme="dark"][data-palette="custom"] .insights-chart {', 'insights');
    expect(contrast(ramp['level-4'], ramp['on-bubble'])).toBeGreaterThanOrEqual(4.5);
  });

  // A stand-in document: this file reads the stylesheet from disk, which needs the node environment.
  const fakeDocument = () => {
    const byId = {};
    const head = { children: [], appendChild(el) { this.children.push(el); byId[el.id] = el; } };
    return { head, getElementById: id => byId[id] || null, createElement: tag => ({ tagName: tag, id: '', textContent: '' }) };
  };

  it('puts one style element in the document and gives emails and chat links its colours', () => {
    const doc = fakeDocument();
    applyCustomPalette(custom, doc);
    applyCustomPalette(custom, doc);
    const styles = doc.head.children;
    expect(styles).toHaveLength(1);
    expect(styles[0].id).toBe('mv-custom-palette');
    expect(styles[0].textContent).toContain('#202830');
    expect(getEmailColors('dark', 'custom')).toEqual({ background: '#202830', text: '#dde3ea' });
    const bubbles = tokens(styles[0].textContent, '[data-theme="dark"][data-palette="custom"] {', 'chat');
    const links = getChatLinkColors('custom', 'dark');
    expect(contrast(links.sent, bubbles['sent-bg'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(links.received, bubbles['received-bg'])).toBeGreaterThanOrEqual(4.5);
  });
});

describe('preset token table', () => {
  it('is the stylesheet\'s own values, so Start from copies a palette exactly', () => {
    for (const [palette, modes] of Object.entries(PALETTE_TOKENS)) {
      for (const mode of ['dark', 'light']) {
        const base = tokens(css, `[data-theme="${mode}"] {`);
        const own = palette === 'indigo' ? {} : tokens(css, `[data-theme="${mode}"][data-palette="${palette}"] {`);
        const sheet = { ...base, ...own };
        expect(Object.keys(modes[mode])).toEqual(DESK_TOKENS);
        for (const key of DESK_TOKENS) expect(modes[mode][key], `${palette} ${mode} ${key}`).toBe(sheet[key]);
      }
    }
    expect(Object.keys(PALETTE_TOKENS)).toEqual(['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'blue']);
  });
});
