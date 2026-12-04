// @vitest-environment jsdom
//
// The Windows main window has no native frame, so this strip is the only way
// to minimize, maximize, restore or close it. Each button must reach the window
// API, and the middle one must say Restore once the window is maximized.

import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const { win } = vi.hoisted(() => ({
  win: {
    minimize: vi.fn(() => Promise.resolve()),
    toggleMaximize: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
    isMaximized: vi.fn(() => Promise.resolve(false)),
    onResized: vi.fn(() => Promise.resolve(() => {})),
  },
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => win }));
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: (sel) => {
    const state = { language: 'en', localeEpoch: 0 };
    return typeof sel === 'function' ? sel(state) : state;
  },
}));

import { WindowCaption } from '../WindowCaption';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('WindowCaption', () => {
  it('is a drag region whose buttons drive the window', () => {
    render(<WindowCaption />);
    expect(screen.getByTestId('window-caption').hasAttribute('data-tauri-drag-region')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    fireEvent.click(screen.getByRole('button', { name: 'Maximize' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(win.minimize).toHaveBeenCalledTimes(1);
    expect(win.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(win.close).toHaveBeenCalledTimes(1);
  });

  it('offers Restore while maximized and re-reads the state on resize', async () => {
    win.isMaximized.mockResolvedValue(true);
    render(<WindowCaption />);
    await waitFor(() => screen.getByRole('button', { name: 'Restore Down' }));
    expect(win.onResized).toHaveBeenCalledTimes(1);
    win.isMaximized.mockResolvedValue(false);
    win.onResized.mock.calls[0][0]();
    await waitFor(() => screen.getByRole('button', { name: 'Maximize' }));
  });
});
