// @vitest-environment jsdom

// WKWebView drops a srcdoc change made while the frame still loads the one before. A new body is
// scanned first, so a frame that stayed on was given '' and, a few ms later, the body: the reader
// stayed blank. No frame stands without a document, so each body gets a frame of its own.
import React from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';

// The client itself, over a daemon that answers when told to (vitest.setup.js stubs it).
vi.unmock('../../services/bodyScan');
const scans = [];
vi.mock('../../services/transport', async (orig) => ({
  ...(await orig()),
  send: vi.fn((method, params) => (method === 'body.scan'
    ? new Promise((done) => scans.push(() => done({ html: params.html, trackers: [], alerts: [] })))
    : new Promise(() => {}))),
}));
vi.mock('../email/EmailActionBar', () => ({ EmailActionBar: () => null }));

const { useMailStore } = await import('../../stores/mailStore');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { EmailViewer } = await import('../EmailViewer');
const { OriginalFrame } = await import('../OriginalFrame');
const { EmailPreviewFrame } = await import('../email/EmailPreviewFrame');

const mail = (html) => ({
  uid: 1, _accountId: 'acct-1', _mailbox: 'INBOX', subject: 'S', messageId: '<m@x>',
  from: { name: 'A', address: 'a@example.test' }, to: [{ address: 'me@example.test' }],
  html, text: '', attachments: [], flags: ['\\Seen'], date: '2026-10-01',
});
const answer = () => act(async () => { scans.splice(0).forEach((done) => done()); await new Promise((r) => setTimeout(r, 0)); });
const frame = () => document.querySelector('iframe');

afterEach(() => { cleanup(); scans.length = 0; });

const readers = {
  EmailViewer: {
    open(html) {
      useMailStore.setState({ accounts: [{ id: 'acct-1', email: 'me@example.test' }], activeAccountId: 'acct-1', activeMailbox: 'INBOX',
        selectedEmail: mail(html), selectedThread: null, loadingEmail: false, selectedEmailSource: 'server' });
      render(<EmailViewer />);
    },
    next: (html) => act(() => useMailStore.setState({ selectedEmail: mail(html) })),
  },
  ...Object.fromEntries(Object.entries({ OriginalFrame, EmailPreviewFrame }).map(([name, Reader]) => {
    let view;
    return [name, {
      open(html) { view = render(<Reader html={html} dark={false} title="t" />); },
      next: (html) => view.rerender(<Reader html={html} dark={false} title="t" />),
    }];
  })),
};

it.each(Object.keys(readers))('%s gives every body a frame of its own', async (name) => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  useSettingsStore.setState({ emailRenderer: 'web' });
  readers[name].open(`<p>First ${name}</p>`);
  expect(frame()).toBe(null);
  await answer();
  const first = frame();
  expect(first.getAttribute('srcdoc')).toContain(`First ${name}`);
  readers[name].next(`<p>Second ${name}</p>`);
  expect(frame()).toBe(null);
  await answer();
  expect(frame()).not.toBe(first);
  expect(frame().getAttribute('srcdoc')).toContain(`Second ${name}`);
});

it('no reader mounts a frame before its document', () => {
  for (const file of ['EmailViewer', 'OriginalFrame', 'ChatBubbleView', 'email/ThreadView', 'email/FullViewEmailModal', 'email/EmailPreviewFrame']) {
    const source = readFileSync(`src/components/${file}.jsx`, 'utf8');
    const frames = [...source.matchAll(/<iframe\n[\s\S]*?srcDoc=\{(\w+)\}/g)];
    expect(frames.length, file).toBeGreaterThan(0);
    for (const { 1: html, index } of frames) {
      expect(source.slice(0, index).trimEnd(), `${file}: ${html}`).toMatch(new RegExp(`(\\b${html} && \\(?|!${html} \\? null : \\()$`));
    }
  }
});
