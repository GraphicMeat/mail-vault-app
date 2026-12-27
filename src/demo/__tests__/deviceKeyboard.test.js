// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { installDeviceKeyboard } from '../deviceKeyboard.js';

it('stays put while a press lasts, as a phone\'s does, so the row under the finger gets the click', () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<input id="field"><button id="row">Row</button>';
  installDeviceKeyboard();
  const field = document.getElementById('field');
  const row = document.getElementById('row');
  const board = document.querySelector('.demo-keyboard');
  field.focus();
  expect(board.hidden).toBe(false);

  row.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  row.focus();
  vi.runAllTimers();
  expect(board.hidden).toBe(false);

  row.dispatchEvent(new Event('pointerup', { bubbles: true }));
  vi.runAllTimers();
  expect(board.hidden).toBe(true);
  vi.useRealTimers();
});
