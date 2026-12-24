// @vitest-environment jsdom
// The phone's preferences (prefs.js).
import { describe, it, expect } from 'vitest';
import {
  PREF_DEFAULTS, PALETTES, readPrefs, visibleAccounts, afterDeleteRow, htmlToText, signatureFor, applyLook,
} from '../prefs.js';

it('uses two preview lines on first launch and preserves an explicit one-line choice', () => {
  expect(readPrefs({})).toMatchObject({
    theme: 'system', listDensity: 'comfortable', emailListStyle: 'compact', listPreviewLines: 2,
  });
  expect(readPrefs({ listPreviewLines: 1 }).listPreviewLines).toBe(1);
});

describe('prefs.js', () => {
  it('reads the engine answer over the defaults, keeping a default for a wrong type', () => {
    expect(readPrefs(null)).toEqual(PREF_DEFAULTS);
    const p = readPrefs({ theme: 'dark', sendDelay: '10', confirmBeforeDelete: true, extra: 1 });
    expect(p).toMatchObject({ theme: 'dark', sendDelay: 0, confirmBeforeDelete: true });
    expect(p).not.toHaveProperty('extra');
  });

  it('leaves hidden accounts out', () => {
    expect(visibleAccounts([{ id: 'a' }, { id: 'b', hidden: true }, { id: 'c', hidden: false }]).map((a) => a.id)).toEqual(['a', 'c']);
  });

  it('picks the row after a delete', () => {
    const rows = ['r0', 'r1', 'r2'];
    const at = (i) => rows[i];
    const same = (r) => r === 'r1';
    expect(afterDeleteRow('next', 1, at, same)).toBe('r2');
    expect(afterDeleteRow('previous', 1, at, same)).toBe('r0');
    expect(afterDeleteRow('none', 1, at, same)).toBe(undefined);
    // the last row: next falls back to the one above; the first: previous to the one below
    expect(afterDeleteRow('next', 2, at, (r) => r === 'r2')).toBe('r1');
    expect(afterDeleteRow('previous', 0, at, (r) => r === 'r0')).toBe('r1');
    expect(afterDeleteRow('next', -1, at, same)).toBe(undefined);
  });

  it('turns a signature into plain text; the account\'s own switch is the only one', () => {
    expect(htmlToText('<p>Ann&nbsp;<b>Example</b></p><div>CEO<br>Corp</div>')).toBe('Ann Example\nCEO\nCorp');
    const html = { signature: { html: '<p>Ann</p>', text: '', enabled: true } };
    expect(signatureFor(html)).toBe('Ann');
    expect(signatureFor({ signature: { html: '<p>x</p>', text: 'Plain', enabled: true } })).toBe('Plain');
    expect(signatureFor({ signature: { text: 'Plain', enabled: false } })).toBe('');
    // Desktop has no signatures-overall setting, so the phone keeps none: no preference turns it off.
    expect(PREF_DEFAULTS).not.toHaveProperty('defaultSignatureEnabled');
    expect(signatureFor({ signature: null })).toBe('');
  });

  it('puts theme and palette on the root', () => {
    const root = document.createElement('html');
    applyLook({ theme: 'light', palette: 'teal' }, root);
    expect([root.getAttribute('data-theme'), root.getAttribute('data-palette')]).toEqual(['light', 'teal']);
    // `system` is resolved to what the system shows (the shared tokens need an explicit theme):
    // dark where the system says nothing.
    applyLook({ theme: 'system', palette: 'nope' }, root);
    expect([root.getAttribute('data-theme'), root.getAttribute('data-palette')]).toEqual([window.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark', 'blue']);
  });

  it('draws a custom palette from its own colours, and has none until one is set', () => {
    expect(PALETTES.at(-1)).toBe('custom');
    expect(PREF_DEFAULTS.customPalette).toEqual({});
    applyLook({ theme: 'dark', palette: 'custom', customPalette: { dark: { seed: { bg: '#202830', text: '#dde3ea', accent: '#7fb3d5' }, over: {} } } });
    expect(document.documentElement.getAttribute('data-palette')).toBe('custom');
    expect(document.getElementById('mv-custom-palette').textContent).toContain('--mail-bg: #202830');
  });

  it('takes every desk palette desktop has, muted ones too', () => {
    const root = document.createElement('html');
    for (const palette of ['mono', 'slate', 'stone', 'sage', 'clay']) {
      applyLook({ theme: 'dark', palette }, root);
      expect(root.getAttribute('data-palette')).toBe(palette);
    }
  });
});
