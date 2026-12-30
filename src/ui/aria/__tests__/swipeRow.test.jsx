// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { GridList } from 'react-aria-components';
import { ListItem } from '../IOSListItem';

afterEach(cleanup);

function Row() {
  return (
    <GridList aria-label="Inbox">
      <ListItem
        id="m1"
        textValue="Message"
        shown
        reveal={() => {}}
        onRemove={() => {}}
        deleteLabel="Archive"
        onLeading={() => {}}
        leading={{ className: 'swipe-toggleRead', icon: null, label: 'Read' }}
      >
        Message
      </ListItem>
    </GridList>
  );
}

const frame = () => act(() => new Promise((r) => setTimeout(r, 20)));
const offset = (face) => Number(/translateX\((-?[\d.]+)px\)/.exec(face.style.transform)?.[1] ?? 0);

it('opens a row swiped well past the snap point, however far the first move went', async () => {
  const { container } = render(<Row />);
  const face = container.querySelector('.ios-face');
  Object.defineProperty(face, 'offsetWidth', { value: 375 });
  face.setPointerCapture = () => {};
  const at = (type, x, target = face) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: 10, pageX: x, pageY: 10, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
  at('pointerdown', 300);
  await frame();
  // A big first move: the row is already well along when the drag reports its start.
  for (const x of [240, 200, 160]) {
    at('pointermove', x, window);
    await frame();
  }
  at('pointerup', 160, window);
  await act(() => new Promise((r) => setTimeout(r, 1500)));
  expect(offset(face)).toBe(-100);
});

it('sizes the actions to the gap the swipe opened, so the label shows inside it', () => {
  const { container } = render(<Row />);
  const [lead, trail] = container.querySelectorAll('.ios-delete');
  expect(lead.style.width).toBe('calc(var(--x))');
  expect(trail.style.width).toBe('calc(-1 * var(--x))');
});

it('clips the action label to that gap, so a row at rest shows none of it', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync('src/ui/aria/mail-grid.css', 'utf8');
  expect(/\.ios-delete\s*\{[^}]*overflow:\s*hidden/.test(css)).toBe(true);
});

it('lays each label out at its open width, so a moving gap never rewraps it', async () => {
  const { container } = render(<Row />);
  expect(container.querySelectorAll('.ios-delete > .ios-action')).toHaveLength(2);
  const { readFileSync } = await import('node:fs');
  const css = readFileSync('src/ui/aria/mail-grid.css', 'utf8');
  expect(/\.ios-action\s*\{[^}]*flex:\s*none[^}]*width:\s*100px/.test(css)).toBe(true);
});

// A conversation goes from some of its mail picked to none or all: its circle changes where it
// stands, as any row's does. Another element there would slide in anew.
it('keeps the selection circle in place as a conversation goes from partly picked to not', () => {
  const list = (partial, checked) => (
    <GridList aria-label="Inbox">
      <ListItem id="t1" textValue="Thread" checked={checked} data-partial={partial || undefined}>Thread</ListItem>
    </GridList>
  );
  const { container, rerender } = render(list(false, false));
  const circle = container.querySelector('.ios-face > svg');
  expect(circle.querySelector('circle')).toBeTruthy();
  rerender(list(true, true));
  expect(container.querySelector('.ios-face > svg')).toBe(circle);
  expect(circle.querySelector('[d="M8 12H16"]')).toBeTruthy();
  rerender(list(false, false));
  expect(container.querySelector('.ios-face > svg')).toBe(circle);
  expect(circle.querySelector('[d="M8 12H16"]')).toBeNull();
});
