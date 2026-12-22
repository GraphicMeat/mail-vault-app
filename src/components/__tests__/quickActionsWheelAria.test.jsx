// @vitest-environment jsdom
// The wheel in the panel the app really draws it in: the desktop and the phone build both put the
// React Aria Popover (ui/aria/panels.jsx) in place of components/ui/Popover (aria-workspace.mjs).
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { QuickActionsConfigured } from '../QuickActionsWheel';

vi.mock('../ui/Popover', () => import('../../ui/aria/panels.jsx'));
globalThis.CSS ??= { escape: (s) => String(s) };
globalThis.CSS.escape ??= (s) => String(s);

const icon = () => <span aria-hidden="true">.</span>;
const descriptors = ['archive', 'reply', 'delete'].map((action) => ({ id: action, action, label: action, Icon: icon, onActivate: vi.fn() }));
const config = (mode) => ({ mode, entries: descriptors.map(({ id, action }) => ({ id, action })), favoriteId: 'archive', palette: 'neutral' });

afterEach(() => cleanup());

describe('a wheel left open for taps, in the React Aria panel', () => {
  const at = { pointerType: 'touch', isPrimary: true, pointerId: 2 };
  let onOpenChange;
  // The menu inside the round panel, as large as it (screens.css).
  const wheel = () => document.querySelector('.quick-actions-radial .review-panel-content > div');
  const wedge = (action) => document.querySelector(`[data-quick-action="${action}"]`);
  const open = () => {
    window.innerWidth = 375;
    window.innerHeight = 700;
    onOpenChange = vi.fn();
    render(<QuickActionsConfigured config={config('radial')} descriptors={descriptors} openAt={{ x: 180, y: 300 }} forceRadial onOpenChange={onOpenChange} />);
    // Centred on 180,300.
    wheel().getBoundingClientRect = () => ({ left: 28, top: 148, width: 304, height: 304 });
    onOpenChange.mockClear();
  };
  afterEach(() => { delete document.elementFromPoint; descriptors.forEach((d) => d.onActivate.mockClear()); });

  it('lights what a new finger is over, all the way, and runs what it lifts on', async () => {
    open();
    document.elementFromPoint = () => wedge('archive');
    fireEvent.pointerDown(wedge('archive'), { ...at, clientX: 250, clientY: 250 });
    expect(wedge('archive').hasAttribute('data-hot')).toBe(true);
    document.elementFromPoint = () => wedge('reply');
    fireEvent.pointerMove(wedge('archive'), { ...at, clientX: 180, clientY: 420 });
    expect(wedge('archive').hasAttribute('data-hot')).toBe(false);
    expect(wedge('reply').hasAttribute('data-hot')).toBe(true);
    fireEvent.pointerUp(wedge('archive'), { ...at, clientX: 180, clientY: 420 });
    expect(descriptors[1].onActivate).toHaveBeenCalledTimes(1);
    expect(descriptors[0].onActivate).not.toHaveBeenCalled();
    await waitFor(() => expect(wheel()).toBeNull());
  });

  it('closes from the centre, by finger or by mouse, and names nothing there', () => {
    open();
    document.elementFromPoint = () => wheel();
    fireEvent.pointerDown(wheel(), { ...at, clientX: 180, clientY: 300 });
    expect(document.querySelector('[data-hot]')).toBeNull();
    fireEvent.pointerUp(wheel(), { ...at, clientX: 180, clientY: 300 });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    cleanup();
    open();
    fireEvent.click(wheel(), { clientX: 185, clientY: 290 });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    for (const d of descriptors) expect(d.onActivate).not.toHaveBeenCalled();
  });

  it('shows no focused wedge until a key is used: the pointer is on the centre', () => {
    open();
    expect(wheel().hasAttribute('data-pointer')).toBe(true);
    fireEvent.keyDown(wheel(), { key: 'ArrowRight' });
    expect(wheel().hasAttribute('data-pointer')).toBe(false);
  });
});
