// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import postcss from 'postcss';

const parse = file => postcss.parse(readFileSync(file, 'utf8'));
const flat = selector => selector.replace(/\s+/g, ' ');

// iOS keeps the layout viewport under the keyboard, so a fixed layer outside #root has to be told
// where the visible part is (phoneViewport.js: --phone-top, --phone-height).
it('keeps every layer with fields above the keyboard: dialogs, sheets and panels', () => {
  const rules = {};
  parse('src/preview/phone.css').walkRules(rule => {
    if (!flat(rule.parent.selector || '').includes('[data-phone-keyboard]')) return;
    rules[flat(rule.selector)] = Object.fromEntries(rule.nodes.filter(n => n.type === 'decl').map(d => [d.prop, d.value]));
  });
  const layers = Object.entries(rules).find(([selector]) => selector.includes('.filter-scrim'));
  expect(layers).toBeTruthy();
  const [selector, layer] = layers;
  expect(selector).toContain('.fixed:has(> .mail-dialog');
  expect(layer['padding-top']).toContain('var(--phone-top');
  expect(layer['padding-bottom']).toMatch(/100dvh - var\(--phone-top, 0px\) - var\(--phone-height\)/);
  const drawer = Object.entries(rules).find(([s]) => s === '& .compact-drawer')?.[1];
  expect(drawer).toEqual({ height: 'var(--phone-height)', 'margin-top': 'var(--phone-top, 0px)' });
  // Snooze's own time stood under the keyboard, at the foot of its sheet.
  const menu = Object.entries(rules).find(([s]) => s === '& .review-panel.review-sheet')?.[1];
  expect(menu?.bottom).toBe('calc(100dvh - var(--phone-top, 0px) - var(--phone-height))');
  expect(menu?.['max-height']).toContain('var(--phone-height)');
  expect(menu?.['overflow-y']).toBe('auto');
  // dvh does not shrink for the iOS keyboard: a sheet measured in it would run off the top.
  const sheet = Object.entries(rules).find(([s]) => s.includes('.filter-dialog'))?.[1];
  expect(sheet?.['max-height']).toContain('var(--phone-height)');
});

// A phone on its side shows about 110pt over the keyboard: compose's header, formatting bar and footer
// took all of it, and what was typed could not be seen.
it('leaves the height to the text while typing on a phone on its side', () => {
  const hidden = [];
  parse('src/preview/phone.css').walkAtRules('media', media => {
    if (media.params !== '(orientation: landscape) and (max-height: 480px)') return;
    media.walkRules(rule => {
      if (rule.selector.includes('[data-phone-keyboard]') && rule.nodes.some(d => d.prop === 'display' && d.value === 'none')) hidden.push(flat(rule.selector));
    });
  });
  expect(hidden).toEqual(["html[data-shell=mobile][data-phone-keyboard]:not([data-key-bar]) .compose-window :is(.compose-footer, [data-testid='editor-toolbar'])"]);
});

// iOS leaves :hover on the last thing tapped, so Archive stayed lit beside the open Move.
it.each([
  ['src/styles/reader-chrome.css', /\.email-action-/],
  ['src/styles/quick-actions.css', /\.quick-action(s-trigger|-button|-destructive)/],
])('lights an action on hover only where a pointer can hover: %s', (file, action) => {
  let hovers = 0;
  parse(file).walkRules(rule => {
    if (!rule.selector.includes(':hover') || !action.test(rule.selector)) return;
    hovers += 1;
    expect(rule.parent.params, rule.selector).toBe('(hover: hover)');
  });
  expect(hovers).toBeGreaterThan(0);
});

it('still lights the open Move button on a phone', () => {
  const lit = [];
  parse('src/styles/reader-chrome.css').walkRules(rule => {
    if (rule.selector.includes('.email-action-button[aria-expanded="true"]')) lit.push(rule.parent.type);
  });
  expect(lit).toEqual(['root']);
});

// The account switcher opens with its search field focused: as tall as the whole screen, its Add
// Account sat under the keyboard (useViewportShift can only move a panel that fits).
it('keeps the account switcher as tall as what the keyboard leaves', () => {
  const css = readFileSync('src/styles/sidebar-navigation.css', 'utf8');
  expect(css).toMatch(/\.sidebar-account-chooser \{[^}]*max-height: min\(460px, calc\(var\(--phone-height, 100vh\) - 16px\)\)/);
});

// Three attachments, one chip to a line, left a folded phone a slice of the letter above Send.
it('keeps the attachments of a letter on one line that scrolls sideways', () => {
  const css = readFileSync('src/preview/phone.css', 'utf8');
  expect(css).toMatch(/\[data-testid='compose-attachments'\] > div:last-child \{[^}]*flex-wrap: nowrap;[^}]*overflow-x: auto;/);
  expect(css).toMatch(/\[data-testid='compose-attachment'\] \{[^}]*flex: none;[^}]*max-width: 85%;/);
  expect(css).toMatch(/\[data-testid='compose-attachment'\] button \{ min-height: 44px; \}/);
});

// At its end a list hands the swipe on, and WebKit pans the whole page over the keyboard with it.
it('keeps a swipe inside the list it began in while the keyboard is up', () => {
  const kept = [];
  parse('src/preview/phone.css').walkDecls('overscroll-behavior-y', d => {
    if (d.value === 'contain') kept.push(`${flat(d.parent.parent.selector || '')} ${flat(d.parent.selector)}`);
  });
  expect(kept).toEqual(['html[data-shell=mobile][data-phone-keyboard] & .overflow-y-auto']);
});
