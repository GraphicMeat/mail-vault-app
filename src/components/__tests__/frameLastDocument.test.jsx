// @vitest-environment jsdom

// WKWebView drops a srcdoc change made a few ms after the one before: the first document lands and
// its `load` fires, the attribute holds the second, and the mail stays in the wrong theme (or
// blank). The theme toggled twice on an open mail is such a pair. The last document must win, in the
// same frame: a new one would lose the scroll position.
import React from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';

const { OriginalFrame } = await import('../OriginalFrame');

const theme = (doc) => doc.documentElement.dataset.mvTheme;
const parse = (html) => new DOMParser().parseFromString(html, 'text/html');

/** The open mail's frame, showing `live`; `writes` counts what is put into it from here on. */
function openMail() {
  const mail = (dark) => <OriginalFrame html="<p>Hi</p>" dark={dark} title="t" />;
  const view = render(mail(false));
  const frame = document.querySelector('iframe');
  const state = { frame, live: parse(frame.getAttribute('srcdoc')), writes: 0, takes: true };
  Object.defineProperty(frame, 'contentDocument', { get: () => state.live });
  state.toggle = (dark) => { view.rerender(mail(dark)); return frame.getAttribute('srcdoc'); };
  Object.defineProperty(frame, 'srcdoc', { set: (html) => { state.writes += 1; if (state.takes) state.live = parse(html); } });
  return state;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('puts the last document back when the frame loaded the one before', () => {
  const mail = openMail();
  const dark = mail.toggle(true);
  mail.toggle(false);
  mail.live = parse(dark);
  fireEvent.load(mail.frame);
  expect(theme(mail.live)).toBe('light');
  expect(document.querySelector('iframe')).toBe(mail.frame);
});

it('does not wait for the load of a dropped document whose images are slow', () => {
  const mail = openMail();
  mail.live = parse(mail.toggle(true));
  mail.toggle(false);
  act(() => vi.advanceTimersByTime(1000));
  expect(theme(mail.live)).toBe('light');
});

it('tells two documents of one theme apart', () => {
  const mail = openMail();
  const first = mail.live;
  mail.toggle(true);
  const last = mail.toggle(false);
  fireEvent.load(mail.frame);
  expect(mail.live).not.toBe(first);
  expect(mail.live.head.innerHTML).toBe(parse(last).head.innerHTML);
});

it('writes nothing when the last document is the one shown', () => {
  const mail = openMail();
  mail.live = parse(mail.toggle(true));
  fireEvent.load(mail.frame);
  act(() => vi.advanceTimersByTime(10_000));
  expect(mail.writes).toBe(0);
});

it('gives up on a frame that takes no document', () => {
  const mail = openMail();
  mail.takes = false;
  mail.toggle(true);
  for (let i = 0; i < 30; i++) fireEvent.load(mail.frame);
  act(() => vi.advanceTimersByTime(60_000));
  expect(mail.writes).toBeGreaterThan(0);
  expect(mail.writes).toBeLessThan(10);
});

it('opens another mail in the same frame at its top, and a rebuild of one where it was', () => {
  const mail = (html, dark = false) => <OriginalFrame html={html} dark={dark} title="t" />;
  const view = render(mail('<p>One</p>'));
  let live = null;
  const own = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', { configurable: true, get: () => live });
  const show = (next) => {
    if (next) view.rerender(next);
    live = parse(document.querySelector('iframe').getAttribute('srcdoc'));
    fireEvent.load(document.querySelector('iframe'));
    return live.documentElement;
  };
  try {
    show().scrollTop = 240;
    expect(show(mail('<p>One</p>', true)).scrollTop).toBe(240);
    expect(show(mail('<p>Two</p>', true)).scrollTop).toBe(0);
  } finally { Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', own); }
});

it('every reader that writes srcdoc into a frame of its own checks it', () => {
  for (const file of ['EmailViewer', 'OriginalFrame', 'ChatBubbleView', 'email/ThreadView', 'email/FullViewEmailModal', 'email/EmailPreviewFrame']) {
    const source = readFileSync(`src/components/${file}.jsx`, 'utf8');
    const docs = new Set([...source.matchAll(/<iframe\n[\s\S]*?srcDoc=\{(\w+)\}/g)].map((m) => m[1]));
    expect(docs.size, file).toBeGreaterThan(0);
    for (const doc of docs) expect(source, file).toMatch(new RegExp(`useFrameDocument\\(\\w+, ${doc}, \\w+\\)`));
  }
});
