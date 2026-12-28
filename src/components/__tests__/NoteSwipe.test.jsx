// @vitest-environment jsdom
// A note from MailVault is swiped away as a mail is.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { GridList, GridListItem } from 'react-aria-components';
import { setLocale } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { NoteSwipe } from '../NoteSwipe';

const onRemove = vi.fn(), onRead = vi.fn(), onClick = vi.fn();
beforeEach(async () => {
  await setLocale('en');
  useSettingsStore.setState({ swipeLeftAction: 'archive', swipeRightAction: 'toggleRead', trackpadSwipeEnabled: true });
  [onRemove, onRead, onClick].forEach((f) => f.mockClear());
});
afterEach(cleanup);

const wait = (ms) => act(() => new Promise((r) => setTimeout(r, ms)));
const draw = (props) => {
  render(<NoteSwipe data-testid="row" onRemove={onRemove} onRead={onRead} onClick={onClick} {...props}>Lesson</NoteSwipe>);
  const row = screen.getByTestId('row');
  Object.defineProperty(row, 'offsetWidth', { value: 375 });
  row.setPointerCapture = () => {};
  return row;
};
const offset = (row) => Number(/translateX\((-?[\d.]+)px\)/.exec(row.style.transform)?.[1] ?? 0);
async function swipe(row, by) {
  const at = (type, x, target) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: 10, pageX: x, pageY: 10, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
  at('pointerdown', 350, row);
  await wait(20);
  for (const part of [0.3, 0.6, 1]) { at('pointermove', 350 + by * part, window); await wait(20); }
  at('pointerup', 350 + by, window);
  fireEvent.click(row);
  await wait(900);
}

it('a swipe opens Delete, and Delete removes the note without opening it', async () => {
  const row = draw();
  await swipe(row, -160);
  expect(offset(row)).toBeCloseTo(-100, 0);
  expect(onRemove).not.toHaveBeenCalled();
  const button = screen.getByTestId('note-swipe-left');
  expect(button.textContent).toBe('Delete');
  fireEvent.click(button);
  expect(onRemove).toHaveBeenCalledTimes(1);
  expect(onClick).not.toHaveBeenCalled();
});

it('a full swipe deletes at once', async () => {
  await swipe(draw(), -340);
  expect(onRemove).toHaveBeenCalledTimes(1);
});

it('the other way marks it as read, and a read note has nothing there', async () => {
  const row = draw();
  await swipe(row, 340);
  expect(onRead).toHaveBeenCalledTimes(1);
  cleanup();
  draw({ onRead: undefined });
  expect(screen.queryByTestId('note-swipe-right')).toBeNull();
});

it('a click opens the note; on an open row it only closes it, and so does a press elsewhere', async () => {
  const row = draw();
  await swipe(row, -160);
  fireEvent.pointerDown(row);
  fireEvent.click(row);
  await wait(900);
  expect(offset(row)).toBeCloseTo(0, 0);
  expect(onClick).not.toHaveBeenCalled();
  fireEvent.pointerDown(row);
  fireEvent.click(row);
  expect(onClick).toHaveBeenCalledTimes(1);
  await swipe(row, -160);
  fireEvent.pointerDown(document.body);
  await wait(900);
  expect(offset(row)).toBeCloseTo(0, 0);
});

it('follows the trackpad only while its swipes are on, and a side switched off stays off', async () => {
  const row = draw();
  fireEvent.wheel(row, { deltaX: 30 });
  await wait(900);
  expect(offset(row)).toBeCloseTo(-100, 0);
  act(() => useSettingsStore.setState({ swipeLeftAction: 'none' }));
  expect(screen.queryByTestId('note-swipe-left')).toBeNull();
});

it('a click, or Enter, on a note drawn inside a mail row opens the note and never the mail behind it', async () => {
  const onAction = vi.fn();
  render(
    <GridList aria-label="Mail" onAction={onAction}>
      <GridListItem id="mail" textValue="Mail">
        <NoteSwipe data-testid="row" role="button" tabIndex={0} onRemove={onRemove} onClick={onClick}>Lesson</NoteSwipe>
      </GridListItem>
    </GridList>,
  );
  const row = screen.getByTestId('row');
  const press = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, clientX: 5, clientY: 5 };
  fireEvent.pointerDown(row, { ...press, buttons: 1 });
  fireEvent.pointerUp(row, press);
  fireEvent.click(row, { detail: 1 });
  await wait(120);
  expect(onClick).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(row, { key: 'Enter' });
  fireEvent.keyUp(row, { key: 'Enter' });
  expect(onAction).not.toHaveBeenCalled();
});
