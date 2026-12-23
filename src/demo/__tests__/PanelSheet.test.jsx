// @vitest-environment jsdom
import React, { useRef, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as Navigation from '../../ui/workspace/ResponsiveNavigation';
import { useDismissPopovers } from '../../components/compose/useDismissPopovers';

let media;
beforeEach(() => {
  vi.stubGlobal('CSS', { escape: String, supports: () => false });
  media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows a panel as a bottom sheet on a phone and as the popover on a wide window', () => {
  const { PanelSheet } = Navigation;
  expect(typeof PanelSheet).toBe('function');
  const close = vi.fn();
  render(
    <PanelSheet title="Send later" onClose={close} panel={<div data-testid="popover">Popover</div>}>
      <button>Schedule</button>
    </PanelSheet>,
  );
  const sheet = screen.getByRole('dialog', { name: 'Send later' });
  expect(sheet.closest('.filter-sheet')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Send later' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Schedule' })).toBeTruthy();
  expect(screen.queryByTestId('popover')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(close).toHaveBeenCalled();
  act(() => {
    media.matches = false;
    media.dispatchEvent(new Event('change'));
  });
  expect(screen.getByTestId('popover')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

function Schedule() {
  const scheduleRef = useRef(null);
  const [open, setOpen] = useState(true);
  useDismissPopovers({ showTemplates: false, showSchedulePicker: open, scheduleRef, setShowSchedulePicker: setOpen });
  return (
    <>
      <div ref={scheduleRef}>toggle</div>
      {open && <div data-filter-sheet=""><button>Inside sheet</button></div>}
      <button>Elsewhere</button>
    </>
  );
}

it('keeps Send later open while the sheet, portaled outside the button, is tapped', () => {
  render(<Schedule />);
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Inside sheet' }));
  expect(screen.getByRole('button', { name: 'Inside sheet' })).toBeTruthy();
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Elsewhere' }));
  expect(screen.queryByRole('button', { name: 'Inside sheet' })).toBeNull();
});
