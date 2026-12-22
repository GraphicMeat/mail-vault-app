// @vitest-environment jsdom
// The presentational wheel (QuickActionsWheel.jsx), as the phone renders it: no desktop store or
// translator behind it, a wheel on a window narrower than the desktop's gate, and a wedge a touch
// lit by hand.
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QuickActionsConfigured } from '../QuickActionsWheel';
import { SettingsViewProvider } from '../settings/views/viewContext';

const icon = () => <span aria-hidden="true">.</span>;
const descriptors = ['archive', 'reply', 'delete'].map((action) => ({ id: action, action, label: action, Icon: icon, onActivate: vi.fn() }));
const config = (mode) => ({ mode, entries: descriptors.map(({ id, action }) => ({ id, action })), favoriteId: 'archive', palette: 'neutral' });

afterEach(() => cleanup());

describe('QuickActionsWheel', () => {
  it('draws a wheel on a phone-wide window when forceRadial says so, and a menu when not', () => {
    window.innerWidth = 375;
    window.innerHeight = 700;
    const open = { x: 180, y: 300 };
    const { unmount } = render(<QuickActionsConfigured config={config('radial')} descriptors={descriptors} openAt={open} />);
    expect(document.querySelector('.quick-actions-radial')).toBeNull();
    expect(document.querySelector('.quick-actions-menu')).not.toBeNull();
    unmount();
    render(<QuickActionsConfigured config={config('radial')} descriptors={descriptors} openAt={open} forceRadial />);
    expect(document.querySelector('.quick-actions-radial')).not.toBeNull();
    expect(document.querySelectorAll('.quick-action-radial-item')).toHaveLength(3);
  });

  it('takes its words from the view context, not the desktop translator', () => {
    render(
      <SettingsViewProvider t={(key) => `T:${key}`}>
        <QuickActionsConfigured config={config('menu')} descriptors={descriptors} />
      </SettingsViewProvider>,
    );
    expect(screen.getByRole('button', { name: 'T:quickActions.title' })).toBeTruthy();
  });
});

describe('a wheel left open for taps', () => {
  const at = { pointerType: 'touch', isPrimary: true, pointerId: 2 };
  let onOpenChange;
  const wheel = () => document.querySelector('.quick-actions-radial');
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
