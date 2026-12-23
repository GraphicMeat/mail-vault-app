// @vitest-environment jsdom
// WebKit draws :focus-visible on a button that code focuses after a tap (a sheet's Close, Settings'
// Back). Under a finger a ring says nothing; with a hardware keyboard it is the only cursor.
import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { watchTapFocus } from './tapFocus';

const root = document.documentElement;
let stop;
afterEach(() => { stop?.(); delete root.dataset.tapped; });
const key = (name) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
const press = () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));

it('hides the ring until a key moves the focus, and again after a tap', () => {
  stop = watchTapFocus();
  expect(root.dataset.tapped).toBe('');
  key('a');
  expect(root.dataset.tapped).toBe('');
  key('Tab');
  expect(root.dataset.tapped).toBeUndefined();
  press();
  expect(root.dataset.tapped).toBe('');
  key('ArrowDown');
  expect(root.dataset.tapped).toBeUndefined();
});

it('keeps the ring of a text field', () => {
  expect(readFileSync('src/styles/touch.css', 'utf8'))
    .toMatch(/\[data-tapped\] :is\(:focus-visible, \[data-focus-visible\]\):not\(input, textarea, select, \[contenteditable\]\) \{ outline: none !important; \}/);
});
