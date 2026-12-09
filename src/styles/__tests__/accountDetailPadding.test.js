import { describe, expect, it } from 'vitest';
import { readStyleSheet } from './readStyleSheet.js';

// Settings > Accounts nests the account's own tabs (Profile, Aliases, Connection, Advanced) inside
// the page's tabs (Accounts, Groups, Order). Both panels are `.settings-form`, and
// `.settings-form .settings-form { padding: 0 }` strips the inner one, so the detail pane's
// content ran flush against its left edge. The detail panel needs a padding rule that wins.
const css = readStyleSheet('src/styles/index.css')
  + readStyleSheet('src/styles/account-settings-navigation.css');

const specificity = (selector) => (selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) || []).length;
const NESTED_RESET = specificity('.settings-form .settings-form');

function rules(source) {
  const found = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(source))) {
    for (const sel of m[1].split(',')) found.push({ selector: sel.trim(), body: m[2] });
  }
  return found;
}

function block(source, header) {
  const start = source.indexOf(header);
  expect(start, header).toBeGreaterThan(-1);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error(`unterminated ${header}`);
}

const detailPanelPadding = (source) => rules(source).filter(r =>
  r.selector.includes('.account-settings-detail')
  && /\.settings-form|\[role="tabpanel"\]/.test(r.selector)
  && specificity(r.selector) > NESTED_RESET
  && /(^|;)\s*padding:\s*(?!0\s*;)[^;]+/.test(r.body));

describe('account detail panel padding', () => {
  it('pads the nested detail panel over the nested-form reset', () => {
    const narrow = block(css, '@container (max-width: 520px)');
    const wide = css.replace(narrow, '');
    const hit = detailPanelPadding(wide);
    expect(hit.map(r => r.selector)).not.toEqual([]);
    expect(hit.at(-1).body).toMatch(/padding:\s*28px/);
  });

  it('keeps the narrow container padding for the nested detail panel', () => {
    const hit = detailPanelPadding(block(css, '@container (max-width: 520px)'));
    expect(hit.map(r => r.selector)).not.toEqual([]);
    expect(hit.at(-1).body).toMatch(/padding:\s*20px 16px/);
  });
});
