// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useBubbleDrag } from '../useBubbleDrag';
import { BubbleGrip } from '../../components/ui/BubbleGrip';
import { useSettingsStore } from '../../stores/settingsStore';

const HEIGHT = 1000;
const REST = 900;
const open = vi.fn();

function Stack() {
  return <div data-testid="stack" {...useBubbleDrag()}><BubbleGrip /><button type="button" onClick={open}>Draft</button></div>;
}
const stack = () => screen.getByTestId('stack');
const drawn = () => Number(stack().style.getPropertyValue('--bubbles-lift'));
const stored = () => useSettingsStore.getState().bubblesLift;
const pointer = (type, el, clientY, { buttons = type === 'pointerup' ? 0 : 1, ...init } = {}) => act(() => {
  el.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: 50, clientY }),
    { pointerId: 1, isPrimary: true, pointerType: 'mouse', ...init }));
});

beforeEach(() => {
  vi.useFakeTimers();
  open.mockClear();
  window.innerHeight = HEIGHT;
  useSettingsStore.setState({ bubblesLift: 0 });
  // The page's CSS: raised by the lift, never past 80% of the window.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
    return { top: REST - Math.min(0.8, Number(this.style.getPropertyValue('--bubbles-lift')) || 0) * HEIGHT };
  });
  render(<Stack />);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('moving the minimized windows', () => {
  it('follows the grip at once, highlighted, and stores where it is let go', () => {
    const grip = screen.getByRole('slider');
    pointer('pointerdown', grip, 900);
    expect(stack().hasAttribute('data-lifting')).toBe(true);
    pointer('pointermove', grip, 600);
    expect(drawn()).toBeCloseTo(0.3);
    expect(stored()).toBe(0);
    pointer('pointerup', grip, 600);
    expect(stack().hasAttribute('data-lifting')).toBe(false);
    expect(stored()).toBeCloseTo(0.3);
    expect(grip.getAttribute('aria-valuenow')).toBe('30');
    // Down again, from where it is.
    pointer('pointerdown', grip, 600);
    pointer('pointermove', grip, 700);
    pointer('pointerup', grip, 700);
    expect(stored()).toBeCloseTo(0.2);
  });

  it('lifts a bubble held down, and letting go does not open it', () => {
    const draft = screen.getByRole('button');
    pointer('pointerdown', draft, 900, { pointerType: 'touch' });
    expect(stack().hasAttribute('data-lifting')).toBe(false);
    act(() => vi.advanceTimersByTime(400));
    expect(stack().hasAttribute('data-lifting')).toBe(true);
    pointer('pointermove', draft, 500, { pointerType: 'touch' });
    pointer('pointerup', draft, 500, { pointerType: 'touch' });
    fireEvent.click(draft);
    expect(open).not.toHaveBeenCalled();
    expect(stored()).toBeCloseTo(0.4);
  });

  it('leaves a tap to open the draft', () => {
    const draft = screen.getByRole('button');
    pointer('pointerdown', draft, 900);
    pointer('pointermove', draft, 897);
    pointer('pointerup', draft, 897);
    fireEvent.click(draft);
    act(() => vi.advanceTimersByTime(1000));
    expect(open).toHaveBeenCalledTimes(1);
    expect(stack().hasAttribute('data-lifting')).toBe(false);
    expect(stored()).toBe(0);
  });

  it('goes back when the drag is cancelled', () => {
    const grip = screen.getByRole('slider');
    pointer('pointerdown', grip, 900);
    pointer('pointermove', grip, 600);
    pointer('pointercancel', grip, 600);
    expect(drawn()).toBe(0);
    expect(stored()).toBe(0);
  });

  it('stores the height it is drawn at, not how far past the edge the pointer went', () => {
    const grip = screen.getByRole('slider');
    pointer('pointerdown', grip, 900);
    pointer('pointermove', grip, 0);
    pointer('pointerup', grip, 0);
    expect(stored()).toBeCloseTo(0.8);
  });

  it('ends when the button was let go over the mail frame', () => {
    const grip = screen.getByRole('slider');
    pointer('pointerdown', grip, 900);
    pointer('pointermove', grip, 600);
    pointer('pointermove', grip, 300, { buttons: 0 });
    expect(stack().hasAttribute('data-lifting')).toBe(false);
    expect(stored()).toBeCloseTo(0.3);
  });

  it('moves with the arrow keys on the grip', () => {
    const grip = screen.getByRole('slider');
    fireEvent.keyDown(grip, { key: 'ArrowUp' });
    fireEvent.keyDown(grip, { key: 'ArrowUp' });
    expect(stored()).toBeCloseTo(0.1);
    fireEvent.keyDown(grip, { key: 'ArrowDown' });
    fireEvent.keyDown(grip, { key: 'ArrowDown' });
    fireEvent.keyDown(grip, { key: 'ArrowDown' });
    expect(stored()).toBe(0);
  });

  it('keeps only a usable height', () => {
    const { setBubblesLift } = useSettingsStore.getState();
    for (const [given, kept] of [[2, 1], [-1, 0], [NaN, 0], [0.01, 0], [0.5, 0.5]]) {
      setBubblesLift(given);
      expect(stored()).toBe(kept);
    }
  });
});
