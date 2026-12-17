// @vitest-environment jsdom
// The reader scrolls as one page: the header, every notice above the mail and the mail itself sit
// in one scroller, so the header folds away as the mail is read; only the action toolbar stays put.
// The mail frame is sized to its document (shared attachEmailIframeAutoSize), which needs the frame
// to be same-origin; it still never runs script.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, cleanup, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const engine = vi.hoisted(() => ({ reply: null }));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method) => {
    if (method === 'mobile.message.body') return engine.reply;
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
  openFile: vi.fn(async () => {}),
  shareFile: vi.fn(async () => {}),
}));

const { default: Viewer, FRAME_SANDBOX } = await import('../Viewer.jsx');

const css = readFileSync(resolve(__dirname, '../mobile.css'), 'utf8');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Every declaration block whose selector list is exactly `selector`, joined. */
const rules = (selector) => [...css.matchAll(new RegExp(`(?:^|[\\n}])\\s*${esc(selector)}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => m[1]).join(';');

const row = {
  uid: 7, subject: 'Weekly digest', fromName: 'Ada', fromAddress: 'ada@example.test', to: [],
  dateMs: Date.UTC(2026, 10, 3, 10, 0), snippet: '', seen: true, flagged: false,
};

beforeEach(() => {
  engine.reply = { html: '<p>Hello <img src="https://img.test/a.png"></p>', text: null, attachments: [], remoteImages: 1, trackers: 0, gone: false };
});
afterEach(cleanup);

const renderViewer = () => render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);

describe('viewer scrolls as one page', () => {
  it('header, image notice and mail share one scroller; the toolbar stays outside it', async () => {
    renderViewer();
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const scroll = document.querySelector('.mv-viewer__scroll');
    expect(scroll).toBeTruthy();
    expect(scroll.contains(document.querySelector('.mv-viewer__top'))).toBe(true);
    expect(scroll.contains(document.querySelector('[data-mv-load-images]'))).toBe(true);
    expect(scroll.contains(document.querySelector('.mv-viewer__framebox'))).toBe(true);
    const toolbar = document.querySelector('.mv-viewer__toolbar');
    expect(toolbar).toBeTruthy();
    expect(scroll.contains(toolbar)).toBe(false);
    // The bar (Back, shield, Keep; docked, the actions) stays over the status bar.
    expect(scroll.contains(document.querySelector('.mv-viewer__bar'))).toBe(false);
  });

  it('the frame is same-origin so it can be sized, and still runs no script', async () => {
    renderViewer();
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const sandbox = document.querySelector('iframe').getAttribute('sandbox');
    expect(sandbox).toBe(FRAME_SANDBOX);
    expect(sandbox.split(' ')).toContain('allow-same-origin');
    expect(sandbox).not.toMatch(/allow-scripts/);
  });

  it('css: one scroller, the header no longer scrolls on its own', () => {
    expect(rules('.mv-viewer__scroll')).toMatch(/overflow-y:\s*auto/);
    expect(rules('.mv-viewer__scroll')).toMatch(/flex:\s*1/);
    expect(rules('.mv-viewer__top')).not.toMatch(/max-height|overflow-y/);
    expect(rules('.mv-viewer__framebox')).not.toMatch(/flex:\s*1/);
  });

  it('css: the image notice wraps its button under the text on a narrow screen', () => {
    expect(rules('.mv-viewer__images')).toMatch(/flex-wrap:\s*wrap/);
  });
});
