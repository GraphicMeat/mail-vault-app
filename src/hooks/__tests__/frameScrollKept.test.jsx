// @vitest-environment jsdom

// A frame of a fixed height (full view, a chat bubble) scrolls inside itself. Every rebuild of the
// document (theme, link safety, text size, a dropped document written again) loads a new one, at the
// top: the reader's place must follow for the same mail, and never into another one.
import React, { useRef } from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useFrameDocument } from '../useFrameDocument';

const live = new WeakMap();
const original = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');
let builds = 0;
const build = () => {
  builds += 1;
  return `<html><head><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-n${builds}'"></head><body>Hi</body></html>`;
};

function Reader({ doc, mail }) {
  const ref = useRef(null);
  useFrameDocument(ref, doc, mail);
  return doc ? <iframe ref={ref} srcDoc={doc} title="mail" /> : null;
}

/** `land` is what the web view does with a srcdoc: its document replaces the one before, at the top. */
function open(mail = 'a') {
  const first = build();
  const view = render(<Reader doc={first} mail={mail} />);
  const page = {
    get frame() { return document.querySelector('iframe'); },
    get doc() { return live.get(page.frame); },
    land(html, { load = true } = {}) {
      live.set(page.frame, new DOMParser().parseFromString(html, 'text/html'));
      if (load) fireEvent.load(page.frame);
    },
    show(doc, of = mail) { view.rerender(<Reader doc={doc} mail={of} />); return doc; },
    scroll(top, box = 'documentElement') { page.doc[box].scrollTop = top; page.doc.dispatchEvent(new Event('scroll')); },
    get top() { return page.doc.documentElement.scrollTop; },
  };
  page.land(first);
  return page;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', { configurable: true, get() { return live.get(this) || null; } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', original);
});

it('keeps the place when the same mail is built again', () => {
  const page = open();
  page.scroll(240);
  page.land(page.show(build()));
  expect(page.top).toBe(240);
});

it('keeps it for a mail that scrolls in its body', () => {
  const page = open();
  page.scroll(180, 'body');
  page.land(page.show(build()));
  expect(page.doc.body.scrollTop).toBe(180);
});

it('keeps it over two quick builds, the first landing between them at the top', () => {
  const page = open();
  page.scroll(240);
  page.land(page.show(build()), { load: false });
  page.land(page.show(build()));
  expect(page.top).toBe(240);
});

it('keeps it when the web view drops the second build and it is written again', () => {
  const page = open();
  page.scroll(240);
  const dark = page.show(build());
  const last = page.show(build());
  let wrote = null;
  Object.defineProperty(page.frame, 'srcdoc', { configurable: true, set: (html) => { wrote = html; } });
  page.land(dark);
  expect(wrote).toBe(last);
  page.land(wrote);
  expect(page.top).toBe(240);
});

it('keeps it when the document is seen before its load, still short of its images', () => {
  const page = open();
  page.scroll(240);
  page.land(page.show(build()), { load: false });
  const root = page.doc.documentElement;
  let top = 0, end = 90;
  Object.defineProperty(root, 'scrollTop', { get: () => top, set: (to) => { top = Math.min(to, end); } });
  act(() => vi.advanceTimersByTime(600));
  expect(page.top).toBe(90);
  end = 900;
  fireEvent.load(page.frame);
  expect(page.top).toBe(240);
});

it('keeps it in the new frame a new scan of the mail brings', () => {
  const page = open();
  page.scroll(240);
  page.show('');
  page.land(page.show(build()));
  expect(page.top).toBe(240);
});

it('leaves a reader who scrolled the new document before its load', () => {
  const page = open();
  page.scroll(240);
  page.land(page.show(build()), { load: false });
  act(() => vi.advanceTimersByTime(600));
  page.scroll(30);
  fireEvent.load(page.frame);
  expect(page.top).toBe(30);
  page.land(page.show(build()));
  expect(page.top).toBe(30);
});

// WebKit runs no listener on the document of a frame without allow-scripts (the light original).
it('reads the place off the document where no scroll event comes', () => {
  const page = open();
  page.doc.documentElement.scrollTop = 240;
  page.land(page.show(build()), { load: false });
  act(() => vi.advanceTimersByTime(600));
  expect(page.top).toBe(240);
  page.doc.documentElement.scrollTop = 30;
  fireEvent.load(page.frame);
  expect(page.top).toBe(30);
});

it('keeps it when the shown mail is filed under another name', () => {
  const page = open('INBOX-1');
  page.scroll(240);
  const same = page.frame.getAttribute('srcdoc');
  page.show(same, 'Archive-9');
  page.land(page.show(build(), 'Archive-9'));
  expect(page.top).toBe(240);
});

it('opens another mail at its top, and the first one too when it comes back', () => {
  const page = open('a');
  page.scroll(240);
  page.land(page.show(build(), 'b'));
  expect(page.top).toBe(0);
  page.land(page.show(build(), 'a'));
  expect(page.top).toBe(0);
});

it('forgets the place when another mail had no frame in between', () => {
  const page = open('a');
  page.scroll(240);
  page.show('', 'b');
  page.land(page.show(build(), 'a'));
  expect(page.top).toBe(0);
});

it('every reader names the mail its frame shows', () => {
  for (const file of ['EmailViewer', 'OriginalFrame', 'ChatBubbleView', 'email/ThreadView', 'email/FullViewEmailModal', 'email/EmailPreviewFrame'])
    expect(readFileSync(`src/components/${file}.jsx`, 'utf8'), file).toMatch(/useFrameDocument\(\w+, \w+, [^)]+\)/);
});
