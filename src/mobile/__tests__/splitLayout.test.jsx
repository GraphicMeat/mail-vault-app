// @vitest-environment jsdom
// On a wide screen (the open iPhone Duo, 951x669pt; an iPad) the phone reads as Mail does there:
// the list in the left third, the open message docked in the right two thirds with its actions on
// its top bar, a note there while nothing is open, the open row marked, and compose always at
// hand. On a phone (and the closed Duo) the viewer stays a full-screen layer, as before.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, cleanup, act, waitFor, fireEvent } from '@testing-library/react';

const engine = vi.hoisted(() => ({ handlers: new Map(), calls: [], prefs: {} }));

const ROWS = [
  { uid: 7, dateMs: 3000, subject: 'Plans', fromName: 'Ann', fromAddress: 'ann@example.test', snippet: '', seen: true, flagged: false },
  { uid: 5, dateMs: 1000, subject: 'Lunch', fromName: 'Bob', fromAddress: 'bob@example.test', snippet: '', seen: true, flagged: false },
];

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    switch (method) {
      case 'mobile.ping':
        return { engine: 'test', schema: 2 };
      case 'mobile.accounts.list':
        return { accounts: [{ id: 'a1', email: 'me@example.test', displayName: 'Me' }] };
      case 'mobile.prefs.get':
        return { ...engine.prefs };
      case 'mobile.prefs.set':
        engine.prefs = { ...engine.prefs, ...params };
        return { ...engine.prefs };
      case 'mobile.settings.get':
        return { notifications: 'off', notificationPreview: true };
      case 'mobile.folders.list':
        return { folders: [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen: 0, total: 2, depth: 0, noselect: false }] };
      case 'mobile.sync.refresh':
        return { queued: true };
      case 'mobile.messages.page':
        return { rows: ROWS, nextCursor: null, total: 2, listGen: 1 };
      case 'mobile.message.body':
        return { html: null, text: `Body ${params.uid}`, attachments: [], remoteImages: 0, trackers: 0, alerts: [] };
      default:
        throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
    }
  }),
  listen: vi.fn((name, handler) => {
    if (!engine.handlers.has(name)) engine.handlers.set(name, new Set());
    engine.handlers.get(name).add(handler);
    return () => engine.handlers.get(name)?.delete(handler);
  }),
  takeNotificationTap: vi.fn(async () => null),
  notificationPermission: vi.fn(async () => ({ granted: true })),
  requestNotificationPermission: vi.fn(async () => ({ granted: true })),
  setAppIcon: vi.fn(async () => {}),
}));

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

let wide = false;
let width = 375;
function stubScreen() {
  window.matchMedia = vi.fn((query) => ({
    matches: query.includes('min-width: 700px') ? wide : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
}

async function fresh() {
  globalThis.localStorage?.clear();
  vi.resetModules();
  const { default: App } = await import('../App.jsx');
  return App;
}

const row = (i) => document.querySelector(`[data-mv-list] [data-index="${i}"]`);

let offsetHeight;
let offsetWidth;
const realMatchMedia = window.matchMedia;
beforeEach(() => {
  offsetHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
  offsetWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(375);
});

afterEach(() => {
  offsetHeight.mockRestore();
  offsetWidth.mockRestore();
  cleanup();
  engine.calls.length = 0;
  engine.handlers.clear();
  engine.prefs = {};
  window.matchMedia = realMatchMedia;
  wide = false;
  width = 375;
});

async function openApp() {
  stubScreen();
  const App = await fresh();
  render(<App />);
  await waitFor(() => expect(row(0)?.getAttribute('data-loaded')).toBe('1'));
}

describe('split layout (open Duo)', () => {
  beforeEach(() => { wide = true; width = 951; });

  it('shows the list beside a reader note while nothing is open, with compose', async () => {
    await openApp();
    expect(document.querySelector('.mv-app').classList).toContain('mv-app--split');
    expect(document.querySelector('[data-mv-reader-empty]')).toBeTruthy();
    expect(document.querySelector('[data-mv-compose]')).toBeTruthy();
  });

  it('docks the open message beside the list, marks its row and keeps compose', async () => {
    await openApp();
    await act(async () => { fireEvent.click(row(0)); });
    await waitFor(() => expect(document.querySelector('.mv-viewer')).toBeTruthy());
    const viewer = document.querySelector('.mv-viewer');
    expect(viewer.hasAttribute('data-mv-docked')).toBe(true);
    expect(viewer.getAttribute('aria-modal')).toBeNull();
    expect(document.querySelector('[data-mv-reader-empty]')).toBeNull();
    expect(document.querySelector('[data-mv-compose]')).toBeTruthy();
    expect(row(0).hasAttribute('data-mv-active')).toBe(true);
    expect(row(1).hasAttribute('data-mv-active')).toBe(false);
    // Mail on a wide screen: the actions sit on the reader's top bar, Reply among them.
    const toolbar = viewer.querySelector('.mv-viewer__bar [role="toolbar"]');
    expect(toolbar).toBeTruthy();
    expect(toolbar.querySelector('[data-mv-tool="reply"]')).toBeTruthy();

    // Another row replaces the open one in place.
    await act(async () => { fireEvent.click(row(1)); });
    await waitFor(() => expect(row(1).hasAttribute('data-mv-active')).toBe(true));
    expect(row(0).hasAttribute('data-mv-active')).toBe(false);
    expect(document.querySelectorAll('.mv-viewer')).toHaveLength(1);
  });

  it('closes the docked message with an X at the end of its bar, back to the empty pane', async () => {
    await openApp();
    // Nothing open: no close anywhere.
    expect(document.querySelector('[data-mv-viewer-close]')).toBeNull();
    await act(async () => { fireEvent.click(row(0)); });
    await waitFor(() => expect(document.querySelector('.mv-viewer')).toBeTruthy());
    const bar = document.querySelector('.mv-viewer__bar');
    const close = bar.querySelector('[data-mv-viewer-close]');
    expect(close).toBeTruthy();
    expect(bar.lastElementChild).toBe(close);
    expect(close.getAttribute('aria-label')).toBe('Close');
    // An X, not the full-screen layer's Back chevron; marked as a back control, so on the open
    // Duo it is the pill in the right rail, where every Back sits (duo.test.js).
    expect(close.classList).not.toContain('mv-back');
    expect(close.classList).toContain('mv-viewer__close');
    expect(close.hasAttribute('data-mv-back')).toBe(true);
    await act(async () => { fireEvent.click(close); });
    await waitFor(() => expect(document.querySelector('.mv-viewer')).toBeNull());
    expect(document.querySelector('[data-mv-reader-empty]')).toBeTruthy();
    expect(row(0).hasAttribute('data-mv-active')).toBe(false);
  });
});

describe('one column (phone, closed Duo)', () => {
  it('opens the message as a full-screen layer with Back, no compose, as before', async () => {
    await openApp();
    expect(document.querySelector('.mv-app').classList).not.toContain('mv-app--split');
    expect(document.querySelector('[data-mv-reader-empty]')).toBeNull();
    await act(async () => { fireEvent.click(row(0)); });
    await waitFor(() => expect(document.querySelector('.mv-viewer')).toBeTruthy());
    const viewer = document.querySelector('.mv-viewer');
    expect(viewer.hasAttribute('data-mv-docked')).toBe(false);
    expect(viewer.getAttribute('aria-modal')).toBe('true');
    expect(document.querySelector('[data-mv-viewer-close]')).toBeTruthy();
    expect(document.querySelector('[data-mv-compose]')).toBeNull();
    expect(viewer.querySelector('.mv-viewer__bar [role="toolbar"]')).toBeNull();
    expect(viewer.querySelector('[data-mv-tool="reply"]')).toBeNull();
  });

  it('the closed Duo (466pt) shows Reply on the bottom bar', async () => {
    width = 466;
    await openApp();
    await act(async () => { fireEvent.click(row(0)); });
    await waitFor(() => expect(document.querySelector('.mv-viewer [role="toolbar"]')).toBeTruthy());
    expect(document.querySelector('.mv-viewer [role="toolbar"] [data-mv-tool="reply"]')).toBeTruthy();
  });
});
