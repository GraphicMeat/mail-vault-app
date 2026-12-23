// @vitest-environment jsdom
// A bottom sheet goes down with the finger: Message locations, a picker, a panel.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);
vi.mock('../../workspace/useNarrow', () => ({ useNarrow: () => true, useFoldSplit: () => false, useFoldable: () => false }));
import { Sheet } from '../Sheet';
import PhoneSheet from '../../../mobile/Sheet';
import { PanelSheet } from '../../workspace/ResponsiveNavigation';

const declined = vi.fn();
let phone;
beforeEach(() => {
  phone = true;
  vi.stubGlobal('matchMedia', (query) => ({ matches: phone, media: query, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const drag = (panel, handle) => {
  panel.getBoundingClientRect = () => ({ top: 400, left: 0, width: 390, height: 400, bottom: 800, right: 390 });
  const at = (type, y) => fireEvent(type === 'pointerdown' ? handle : panel, Object.assign(new Event(type, { bubbles: true }), { pointerId: 1, isPrimary: true, button: 0, clientX: 100, clientY: y }));
  at('pointerdown', 410); at('pointermove', 440); at('pointermove', 640); at('pointerup', 640);
};

it('closes Message locations when it is dragged down', async () => {
  const onClose = vi.fn();
  render(<Sheet title="Message locations" onClose={onClose}><p>body</p></Sheet>);
  drag(screen.getByRole('dialog', { hidden: true }), screen.getByText('Message locations'));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it('leaves a side sheet and a mouse alone', async () => {
  phone = false;
  const onClose = vi.fn();
  render(<Sheet title="Message locations" onClose={onClose}><p>body</p></Sheet>);
  drag(screen.getByRole('dialog', { hidden: true }), screen.getByText('Message locations'));
  await new Promise((done) => setTimeout(done, 350));
  expect(onClose).not.toHaveBeenCalled();
});

it('leaves a panel that stands at the side of an open foldable alone', async () => {
  document.documentElement.dataset.fold = 'open';
  const onClose = vi.fn();
  render(<PanelSheet title="Pick" panel={<div />} onClose={onClose}><p>body</p></PanelSheet>);
  drag(document.querySelector('.filter-sheet'), screen.getByText('Pick'));
  await new Promise((done) => setTimeout(done, 350));
  delete document.documentElement.dataset.fold;
  expect(onClose).not.toHaveBeenCalled();
});

it('closes a panel sheet the same way', async () => {
  const onClose = vi.fn();
  render(<PanelSheet title="Pick" panel={<div />} onClose={onClose}><p>body</p></PanelSheet>);
  drag(document.querySelector('.filter-sheet'), screen.getByText('Pick'));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

// Import while it saves, the storage question while it deletes: the sheet does not close, and off the
// screen it still held every tap.
it.each([
  ['a dialog sheet', () => <Sheet title="Import" onClose={declined}><p>body</p></Sheet>, () => screen.getByRole('dialog', { hidden: true }), 'Import'],
  ['a phone sheet', () => <PhoneSheet label="Import" onClose={declined}><h2 className="mv-sheet__title">Import</h2></PhoneSheet>, () => screen.getByRole('dialog'), 'Import'],
])('comes back when %s stays open', async (_, view, panel, title) => {
  declined.mockClear();
  render(view());
  drag(panel(), screen.getByText(title));
  await waitFor(() => expect(declined).toHaveBeenCalledTimes(1));
  expect(panel().style.transform).toContain('400px');
  await waitFor(() => expect(panel().style.transform).toBe(''));
  const backdrop = document.querySelector('.mv-overlay__backdrop');
  if (backdrop) expect(backdrop.style.opacity).toBe('');
  // It can be dragged away again.
  await new Promise((done) => setTimeout(done, 350));
  drag(panel(), screen.getByText(title));
  await waitFor(() => expect(declined).toHaveBeenCalledTimes(2));
});
