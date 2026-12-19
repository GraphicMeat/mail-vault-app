// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ReorderListView } from '../Lists.jsx';

globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const accounts = [{ id: 'a', email: 'a@example.com' }, { id: 'b', email: 'b@example.com' }];
const list = () => render(<ReorderListView accounts={accounts} onReorder={() => {}}>{a => <span>{a.email}</span>}</ReorderListView>);
const coarse = matches => vi.stubGlobal('matchMedia', vi.fn(() => ({ matches, addEventListener() {}, removeEventListener() {} })));

// The phone's web view has no native drag (iPhone WKWebView: a long press lifts a square snapshot
// and never drops). A finger drags the handle instead, with pointer events (views/ReorderListView).
it('orders by the handle with pointer events on a touch screen', () => {
  coarse(true);
  list();
  expect(document.querySelector('[draggable="true"]')).toBeNull();
  expect(screen.getByRole('list').tagName).toBe('OL');
});

it('keeps the drag and drop list with a mouse', () => {
  coarse(false);
  list();
  expect(screen.getByRole('grid')).toBeTruthy();
});
