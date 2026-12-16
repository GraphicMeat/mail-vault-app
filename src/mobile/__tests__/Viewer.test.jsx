// @vitest-environment jsdom
// The viewer: the header straight from the list row, then the body from `mobile.message.body` in a
// sandboxed frame that can neither run script nor reach the app's origin.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], reply: null, inline: null, quick: null, ai: {}, events: {} }));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.message.inlineImages' && engine.inline) return engine.inline;
    // Job ids from the section, so each fetch's events can be told apart: 1.3 is job 13.
    if (method === 'mobile.attachment.fetch' && engine.inline) return { jobId: Number(String(params.section).replace('.', '')) || 1 };
    if (method === 'mobile.ai.quickReplies' && engine.quick) return engine.quick;
    if (method in engine.ai) return engine.ai[method];
    if (method !== 'mobile.message.body') throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
    const r = typeof engine.reply === 'function' ? engine.reply(params) : engine.reply;
    if (r instanceof Error) throw r;
    return r;
  }),
  listen: vi.fn((name, handler) => { engine.events[name] = handler; return () => {}; }),
  openFile: vi.fn(async () => {}),
  shareFile: vi.fn(async () => {}),
}));

const { default: Viewer } = await import('../Viewer.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');

const SANDBOX = 'allow-popups allow-popups-to-escape-sandbox';

const row = {
  uid: 7, subject: 'Weekly digest', fromName: 'Ada Lovelace', fromAddress: 'ada@example.test',
  to: [{ name: 'Grace Hopper', address: 'grace@example.test' }, { name: '', address: 'linus@example.test' }],
  dateMs: Date.UTC(2026, 10, 3, 10, 0), snippet: '', seen: false, flagged: false, hasAttachments: true,
};

const body = (over = {}) => ({
  html: '<p>Hello <img src="https://img.test/a.png"></p>', text: null, attachments: [],
  remoteImages: 0, trackers: 0, gone: false, ...over,
});

// The calls the body makes; quick replies ask mobile.db on their own (QuickReplies.jsx).
const bodyCalls = () => engine.calls.filter(([m]) => m !== 'mobile.ai.quickReplies');

const renderViewer = (props = {}) =>
  render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} {...props} />);

const frame = () => document.querySelector('iframe');
// jsdom may load a frame on its own once mounted (the frame's first load, as the webview's srcdoc
// load is): let it, then count only the loads a test fires.
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
/** A tap on a guarded link: the frame loads again. Returns the loads it took (jsdom's own first
 *  load may not come). */
function tapGuardedLink() {
  let n = 0;
  while (!document.querySelector('[data-mv-link-sheet]') && n < 2) {
    act(() => { fireEvent.load(frame()); });
    n += 1;
  }
  return n;
}

beforeEach(() => { engine.calls = []; engine.reply = body(); engine.inline = null; engine.quick = null; engine.ai = {}; });
afterEach(cleanup);

describe('Viewer', () => {
  it('frame_has_no_same_origin_or_scripts', async () => {
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const f = frame();
    expect(f.getAttribute('sandbox')).toBe(SANDBOX);
    expect(f.getAttribute('sandbox')).not.toMatch(/allow-same-origin|allow-scripts/);
    expect(f.getAttribute('title')).toBe(t('mobile.viewer.frameTitle'));
    expect(f.hasAttribute('src')).toBe(false);
    expect(f.getAttribute('srcdoc')).toContain('<meta http-equiv="Content-Security-Policy"');
    // Besides the body, only the quick replies' question (answered from mobile.db, no network).
    expect(engine.calls.filter(([m]) => m !== 'mobile.ai.quickReplies')).toEqual([['mobile.message.body', { accountId: 'a1', folder: 'INBOX', uid: 7, texts: expect.any(Object) }]]);
  });

  it('quick replies sit under the body; a tap opens a reply with that starter', async () => {
    engine.quick = { show: true, shape: 'proposedTime', starters: null };
    const onCompose = vi.fn();
    renderViewer({ onCompose });
    await waitFor(() => expect(document.querySelector('[data-mv-quick-reply]')).toBeTruthy());
    expect(engine.calls.find(([m]) => m === 'mobile.ai.quickReplies')[1]).toEqual({ accountId: 'a1', folder: 'INBOX', uid: 7, generate: false });
    fireEvent.click(document.querySelector('[data-mv-quick-reply]'));
    expect(onCompose).toHaveBeenCalledWith('reply', t('ai.quickReply.time.accept'));
  });

  it('with AI on, More offers Summarize: reviewed, then read, then usable in a reply', async () => {
    useMobileStore.setState((s) => ({ prefs: { ...s.prefs, aiEnabled: true } }));
    engine.ai = {
      'mobile.ai.prompt': { ok: true, prompt: 'Summarize this', destination: 'https://ai.example.test/v1', leavesDevice: true },
      'mobile.ai.run': { ok: true, text: 'Short summary.' },
    };
    const onCompose = vi.fn();
    renderViewer({ onCompose });
    await waitFor(() => expect(frame()).toBeTruthy());
    fireEvent.click(document.querySelector('[data-mv-tool="more"]'));
    await act(async () => { fireEvent.click(document.querySelector('[data-mv-ai-action="summarize"]')); });
    await waitFor(() => expect(document.querySelector('[data-mv-ai-prompt]')).toBeTruthy());
    expect(engine.calls.find(([m]) => m === 'mobile.ai.prompt')[1]).toEqual({ action: 'summarize', accountId: 'a1', folder: 'INBOX', uid: 7 });
    await act(async () => { fireEvent.click(document.querySelector('[data-mv-ai-send]')); });
    await waitFor(() => expect(document.querySelector('[data-mv-ai-result]')).toBeTruthy());
    expect(engine.calls.find(([m]) => m === 'mobile.ai.run')[1]).toEqual({ action: 'summarize', accountId: 'a1', folder: 'INBOX', uid: 7, confirmed: true });
    expect(document.querySelector('[data-mv-ai-result]').textContent).toBe('Short summary.');
    fireEvent.click(document.querySelector('[data-mv-ai-use]'));
    expect(onCompose).toHaveBeenCalledWith('reply', 'Short summary.');
    useMobileStore.setState((s) => ({ prefs: { ...s.prefs, aiEnabled: false } }));
  });

  it("the bar's actions and More's wear desktop's reader colours", async () => {
    useMobileStore.setState((s) => ({ prefs: { ...s.prefs, quickActionsReader: ['reply', 'flag', 'toggleRead', 'delete'] } }));
    // A phone's width: the bar does not widen, so More holds the rest.
    const wide = window.innerWidth;
    window.innerWidth = 375;
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const tint = (el) => el.style.getPropertyValue('--quick-action-color');
    expect(tint(document.querySelector('[data-mv-tool="reply"]'))).toBe('var(--quick-action-reply)');
    expect(tint(document.querySelector('[data-mv-tool="flag"]'))).toBe('var(--quick-action-star)');
    expect(tint(document.querySelector('[data-mv-tool="seen"]'))).toBe('var(--quick-action-toggle-read)');
    expect(tint(document.querySelector('[data-mv-tool="delete"]'))).toBe('var(--quick-action-delete)');
    fireEvent.click(document.querySelector('[data-mv-tool="more"]'));
    // What More holds depends on the bar's room: each of its actions wears its own colour.
    const inMore = [...document.querySelectorAll('[data-mv-more-action]')];
    expect(inMore.length).toBeGreaterThan(0);
    for (const el of inMore) {
      const action = el.dataset.mvMoreAction;
      const name = { flag: 'star', toggleRead: 'toggle-read', replyAll: 'reply-all' }[action] || action;
      expect(tint(el), action).toBe(`var(--quick-action-${name})`);
    }
    useMobileStore.setState((s) => ({ prefs: { ...s.prefs, quickActionsReader: PREF_DEFAULTS.quickActionsReader } }));
    window.innerWidth = wide;
  });

  it('with AI off, More has no AI action', async () => {
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    fireEvent.click(document.querySelector('[data-mv-tool="more"]'));
    expect(document.querySelector('[data-mv-ai-action]')).toBeNull();
  });

  it('sends the link-safety reason templates in the UI language', async () => {
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const { texts } = engine.calls[0][1];
    for (const key of ['dangerousScheme', 'textMismatch', 'redirect', 'ipAddress']) {
      expect(texts[`linkSafety.reason.${key}`]).toBe(t(`linkSafety.reason.${key}`));
      expect(texts[`linkSafety.reason.${key}`]).not.toBe(`linkSafety.reason.${key}`);
    }
  });

  it('link safety: a tap on a flagged link asks in the app, outside the mail, before anything opens', async () => {
    const evil = 'https://evil.example.net/login';
    engine.reply = body({
      html: `<p><a href="${evil}" data-link-alert="red" title="r">https://bank.example.com</a></p>`,
      alerts: [{ level: 'red', textContent: 'https://bank.example.com', actualUrl: evil, reason: 'goes elsewhere' }],
      maxAlertLevel: 'red',
    });
    const prefs = useMobileStore.getState().prefs;
    expect(prefs.linkSafetyEnabled).toBe(true);
    expect(prefs.linkSafetyClickConfirm).toBe(true);
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const doc = new DOMParser().parseFromString(frame().getAttribute('srcdoc'), 'text/html');
    expect([...doc.querySelectorAll('[href]')].map((e) => e.getAttribute('href'))).not.toContain(evil);
    expect(doc.querySelector('[data-mv-link-sheet]')).toBeNull();

    // The first load is the mail; a later one is a tap on a guarded link.
    await settle();
    expect(document.querySelector('[data-mv-link-sheet]')).toBeNull();
    const first = frame();
    expect(tapGuardedLink()).toBeLessThanOrEqual(2);
    const sheet = screen.getByRole('dialog', { name: t('linkSafety.dangerousLinkDetected') });
    expect(sheet.textContent).toContain('goes elsewhere');
    expect(sheet.textContent).toContain(evil);
    expect(sheet.textContent).toContain('https://bank.example.com');
    const open = sheet.querySelector('[data-mv-link-open]');
    expect(open.textContent).toBe(t('linkSafety.openAnyway'));
    expect(open.getAttribute('href')).toBe(evil);
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
    // The mail is drawn again in a fresh frame, whose own first load asks nothing.
    expect(frame()).not.toBe(first);
    fireEvent.click(sheet.querySelector('[data-mv-link-cancel]'));
    expect(document.querySelector('[data-mv-link-sheet]')).toBeNull();
    await settle();
    expect(document.querySelector('[data-mv-link-sheet]')).toBeNull();

    act(() => useMobileStore.setState({ prefs: { ...prefs, linkSafetyClickConfirm: false } }));
    const marked = new DOMParser().parseFromString(frame().getAttribute('srcdoc'), 'text/html');
    expect(marked.querySelector('a[data-link-alert="red"]').getAttribute('href')).toBe(evil);
    act(() => useMobileStore.setState({ prefs }));
  });

  it('a flagged script link gets no Open anyway', async () => {
    engine.reply = body({
      html: '<p><a href="javascript:alert(1)" data-link-alert="red">click</a></p>',
      alerts: [{ level: 'red', textContent: 'click', actualUrl: 'javascript:alert(1)', reason: 'script' }],
    });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    await settle();
    tapGuardedLink();
    const sheet = screen.getByRole('dialog', { name: t('linkSafety.dangerousLinkDetected') });
    expect(sheet.querySelector('[data-mv-link-open]')).toBeNull();
    expect(sheet.querySelector('[data-mv-link-cancel]')).toBeTruthy();
  });

  it('Open anyway stays in the page until its own click has opened the link', async () => {
    const evil = 'https://evil.example.net/login';
    engine.reply = body({
      html: `<p><a href="${evil}" data-link-alert="red">https://bank.example.com</a></p>`,
      alerts: [{ level: 'red', textContent: 'https://bank.example.com', actualUrl: evil, reason: 'goes elsewhere' }],
    });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    await settle();
    tapGuardedLink();
    const open = screen.getByRole('dialog', { name: t('linkSafety.dangerousLinkDetected') }).querySelector('[data-mv-link-open]');
    // A real tap: React commits the click's updates in a microtask, before the link's own
    // activation (the navigation) runs, and a link no longer in the page goes nowhere.
    const actEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      open.dispatchEvent(click);
      await Promise.resolve();
      await Promise.resolve();
      expect(click.defaultPrevented).toBe(false);
      expect(open.isConnected).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      globalThis.IS_REACT_ACT_ENVIRONMENT = actEnv;
    }
    await waitFor(() => expect(document.querySelector('[data-mv-link-sheet]')).toBeNull());
  });

  it('a frame reload with no flagged link to list opens no sheet and leaves no Back layer', async () => {
    engine.reply = body({ html: '<p>No links here</p>', alerts: [] });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    await settle();
    const push = vi.spyOn(window.history, 'pushState');
    try {
      act(() => { fireEvent.load(frame()); });
      act(() => { fireEvent.load(frame()); });
      expect(document.querySelector('[data-mv-link-sheet]')).toBeNull();
      expect(push).not.toHaveBeenCalled();
    } finally {
      push.mockRestore();
    }
  });

  it('shows the header from the row before the body arrives', async () => {
    let resolve;
    engine.reply = () => new Promise((r) => { resolve = r; });
    renderViewer();
    expect(screen.getByRole('heading', { name: 'Weekly digest' })).toBeTruthy();
    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
    expect(screen.getByText('ada@example.test')).toBeTruthy();
    expect(screen.getByText('Grace Hopper, linus@example.test')).toBeTruthy();
    expect(screen.getByText(t('common.from'))).toBeTruthy();
    expect(screen.getByText(t('common.to'))).toBeTruthy();
    expect(document.querySelector('time').getAttribute('datetime')).toBe(new Date(row.dateMs).toISOString());
    expect(screen.getByRole('status').textContent).toBe(t('mobile.viewer.loading'));
    expect(frame()).toBeNull();
    await act(async () => { resolve(body()); });
    expect(frame()).toBeTruthy();
  });

  it('says when the attachments could not be loaded and retries the body', async () => {
    engine.reply = body({ attachmentsUnknown: true });
    renderViewer();
    await waitFor(() => expect(screen.getByText(t('mobile.viewer.attachmentsUnknown'))).toBeTruthy());
    expect(t('mobile.viewer.attachmentsUnknown')).not.toBe('mobile.viewer.attachmentsUnknown');
    engine.reply = body({ attachmentsUnknown: false });
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }));
    await waitFor(() => expect(screen.queryByText(t('mobile.viewer.attachmentsUnknown'))).toBeNull());
    expect(engine.calls.filter(([m]) => m === 'mobile.message.body').length).toBe(2);
  });

  it('says when the server sent only the start of the message', async () => {
    engine.reply = body({ truncated: true });
    renderViewer();
    await waitFor(() => expect(screen.getByText(t('mobile.viewer.truncated'))).toBeTruthy());
    expect(t('mobile.viewer.truncated')).not.toBe('mobile.viewer.truncated');
    expect(frame()).toBeTruthy();
  });

  it('shows no attachments note for a body whose list is known', async () => {
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    expect(screen.queryByText(t('mobile.viewer.attachmentsUnknown'))).toBeNull();
  });

  it('gone_message_shows_notice', async () => {
    engine.reply = body({ html: null, gone: true });
    renderViewer();
    await waitFor(() => expect(screen.getByText(t('mobile.viewer.gone'))).toBeTruthy());
    expect(frame()).toBeNull();
    expect(screen.getByRole('heading', { name: 'Weekly digest' })).toBeTruthy();
  });

  it('an OpenPGP message no key opens shows the locked notice instead of its ciphertext', async () => {
    engine.reply = body({ html: null, text: '-----BEGIN PGP MESSAGE-----\nhQEMA...', pgp: 'locked' });
    renderViewer();
    await waitFor(() => expect(document.querySelector('[data-mv-pgp-locked]')).toBeTruthy());
    expect(screen.getByText(t('pgp.lockedTitle'))).toBeTruthy();
    expect(screen.getByText(t('pgp.lockedHint'))).toBeTruthy();
    expect(frame()).toBeNull();
    expect(screen.queryByText(t('mobile.viewer.empty'))).toBeNull();
  });

  it('a decrypted OpenPGP message says so and shows the plaintext', async () => {
    engine.reply = body({ html: '<p>The code is 4242</p>', pgp: 'decrypted' });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    expect(screen.getByText(t('pgp.decryptedBadge'))).toBeTruthy();
    expect(frame().getAttribute('srcdoc')).toContain('4242');
    expect(document.querySelector('[data-mv-pgp-locked]')).toBeNull();
  });

  it('load_images_rebuilds_with_remote', async () => {
    engine.reply = body({ remoteImages: 3 });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const before = frame();
    expect(before.getAttribute('srcdoc')).toContain("img-src data: cid:;");
    expect(before.getAttribute('srcdoc')).not.toContain('https:;');
    const button = screen.getByRole('button', { name: t('mobile.viewer.loadImages', { count: 3 }) });
    expect(button.textContent).toBe('Load images (3)');
    // Desktop's Button at the phone's `touch` size: `min-h-11`, a 44px minimum.
    expect(button.classList.contains('min-h-11')).toBe(true);
    fireEvent.click(button);
    const after = frame();
    expect(after.getAttribute('srcdoc')).toContain('img-src data: cid: https:;');
    // A new frame, not a second srcdoc write into the one still loading.
    expect(after).not.toBe(before);
    expect(after.getAttribute('sandbox')).toBe(SANDBOX);
    expect(screen.queryByRole('button', { name: t('mobile.viewer.loadImages', { count: 3 }) })).toBeNull();
    expect(bodyCalls()).toHaveLength(1);
  });

  // Review Focus 5 / owner decision 3: a free user's body keeps its tracking pixel (stripping is
  // Premium), so the frame is what keeps it from loading. Nothing remote may leave the viewer, the
  // pixel included, until the user taps Load images; the bar says the hidden images can track.
  it('a free body with a kept tracking pixel makes no request until Load images', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    engine.reply = body({
      html: '<p>Hi</p><img src="https://cdn.test/hero.jpg">'
        + '<div style="background:url(https://cdn.test/bg.png)">x</div>'
        + '<link rel="stylesheet" href="https://cdn.test/a.css">'
        + '<img src="https://track.test/open.gif" width="1" height="1">',
      remoteImages: 3, trackers: 1, trackersStripped: false,
    });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const doc = frame().getAttribute('srcdoc');
    const csp = doc.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)[1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/https?:/);
    // No marker element claims a tracker was blocked (the frame's CSS names the attribute anyway).
    expect(doc).not.toMatch(/<[a-z]+[^>]*data-mv-tracker-blocked/);
    expect(doc).toContain('https://track.test/open.gif');
    expect(screen.getByText(t('mobile.viewer.imagesTrack'))).toBeTruthy();
    expect(screen.queryByText(t('mobile.viewer.imagesBlocked'))).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bodyCalls().map(([m]) => m)).toEqual(['mobile.message.body']);

    fireEvent.click(screen.getByRole('button', { name: t('mobile.viewer.loadImages', { count: 3 }) }));
    const after = frame().getAttribute('srcdoc').match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)[1];
    expect(after).toContain("default-src 'none'");
    expect(after).toContain('img-src data: cid: https:;');
    expect(after.replace('img-src data: cid: https:;', '')).not.toMatch(/https?:/);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('says nothing about tracking when the engine stripped the pixels', async () => {
    engine.reply = body({ remoteImages: 1, trackers: 1, trackersStripped: true });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    expect(screen.getByText(t('mobile.viewer.imagesBlocked'))).toBeTruthy();
    expect(screen.queryByText(t('mobile.viewer.imagesTrack'))).toBeNull();
  });

  it('Premium: a shield with the count opens the list of the pixels that were removed', async () => {
    engine.reply = body({
      remoteImages: 1, trackers: 2, trackersStripped: true,
      trackerList: [{ vendor: 'Mailchimp', domain: 'list-manage.com' }, { vendor: 'track.example.net', domain: 'track.example.net' }],
    });
    renderViewer();
    const shield = await screen.findByRole('button', { name: t('alert.tracker.trackingBlocked', { count: 2 }) });
    expect(shield.getAttribute('data-mv-tracker-shield')).toBe('blocked');
    expect(shield.textContent).toBe('2');
    fireEvent.click(shield);
    const list = await waitFor(() => {
      const el = document.querySelector('[data-mv-tracker-list]');
      expect(el).toBeTruthy();
      return el;
    });
    expect(list.textContent).toContain('Mailchimp');
    expect(list.textContent).toContain('list-manage.com');
    expect(list.querySelectorAll('li')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: t('common.close') }));
    expect(document.querySelector('[data-mv-tracker-list]')).toBeNull();
  });

  it('free: a locked shield opens the paywall on tracker blocking, and the bar copy stays', async () => {
    useMobileStore.getState().closePaywall();
    engine.reply = body({ remoteImages: 2, trackers: 1, trackersStripped: false, trackerList: [{ vendor: 'x', domain: 'x' }] });
    renderViewer();
    const shield = await screen.findByRole('button', { name: t('alert.tracker.emailTracks', { count: 1 }) });
    expect(shield.getAttribute('data-mv-tracker-shield')).toBe('locked');
    expect(screen.getByText(t('mobile.viewer.imagesTrack'))).toBeTruthy();
    fireEvent.click(shield);
    expect(document.querySelector('[data-mv-tracker-list]')).toBeNull();
    expect(useMobileStore.getState().paywall).toEqual({ feature: 'trackerBlocking' });
  });

  it('Premium with blocking turned off: the pixels are kept, and the shield opens their list, not the paywall', async () => {
    useMobileStore.getState().closePaywall();
    useMobileStore.setState({ premium: { premium: true, source: 'apple', expiresMs: null } });
    try {
      engine.reply = body({ remoteImages: 2, trackers: 1, trackersStripped: false, trackerList: [{ vendor: 'x', domain: 'x' }] });
      renderViewer();
      const shield = await screen.findByRole('button', { name: t('alert.tracker.emailTracks', { count: 1 }) });
      fireEvent.click(shield);
      await waitFor(() => expect(document.querySelector('[data-mv-tracker-list]')).toBeTruthy());
      expect(useMobileStore.getState().paywall).toBeNull();
    } finally {
      useMobileStore.setState({ premium: { premium: false, source: null, expiresMs: null } });
    }
  });

  it('no shield when the message has no tracking pixel', async () => {
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    expect(document.querySelector('[data-mv-tracker-shield]')).toBeNull();
  });

  it('cleans the mail once: Load images reuses it and parses nothing', async () => {
    engine.reply = body({ remoteImages: 2 });
    const spy = vi.spyOn(DOMParser.prototype, 'parseFromString');
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const afterOpen = spy.mock.calls.length;
    expect(afterOpen).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: t('mobile.viewer.loadImages', { count: 2 }) }));
    expect(frame().getAttribute('srcdoc')).toContain('img-src data: cid: https:;');
    expect(spy.mock.calls.length).toBe(afterOpen);
    spy.mockRestore();
  });

  it('no load-images bar when nothing remote is in the mail', async () => {
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Load image/ })).toBeNull();
  });

  it('a text body goes into the frame escaped', async () => {
    engine.reply = body({ html: null, text: '<b>not bold</b> https://example.test/' });
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    const doc = frame().getAttribute('srcdoc');
    expect(doc).toContain('&lt;b&gt;not bold&lt;/b&gt;');
    expect(doc).toContain('<a href="https://example.test/" rel="noopener noreferrer">');
  });

  it('lists attachments as chips with name and size', async () => {
    engine.reply = body({
      html: '<p>See <img src="cid:logo@x"></p>',
      attachments: [
        { section: '2', filename: 'report.pdf', mime: 'application/pdf', size: 245760, contentId: null },
        { section: '3', filename: null, mime: 'image/png', size: 512, contentId: null },
        { section: '4', filename: 'logo.png', mime: 'image/png', size: 900, contentId: '<logo@x>' },
      ],
    });
    renderViewer();
    // Every part is a chip, an inline `cid:` image too while its bytes are not on the phone.
    const list = await screen.findByRole('list', { name: t('common.attachmentCount', { count: 3 }) });
    const items = list.querySelectorAll('li');
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain('report.pdf');
    expect(items[0].textContent).toMatch(/240 kB|240 KB/);
    expect(items[1].textContent).toContain(t('mobile.viewer.attachment'));
    expect(items[2].textContent).toContain('logo.png');
    // One button per chip (AttachmentChip.test.jsx has the states), each for its own part.
    const buttons = list.querySelectorAll('button');
    expect([...buttons].map((b) => b.getAttribute('data-mv-attachment'))).toEqual(['2', '3', '4']);
    expect(list.querySelector('a')).toBeNull();
  });

  it('draws inline cid: images from the parts on the phone, as data: URLs, without a chip', async () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';
    engine.reply = body({
      html: '<p>Logo <img src="cid:logo%40x"> and <img src="cid:chart@x"></p>',
      attachments: [
        { section: '1.2', filename: 'logo.png', mime: 'image/png', size: 90, contentId: '<logo@x>', kind: 'file' },
        { section: '1.3', filename: 'chart.png', mime: 'image/png', size: 90, contentId: '<chart@x>', kind: 'file' },
        { section: '2', filename: 'report.pdf', mime: 'application/pdf', size: 900, contentId: null, kind: 'file' },
      ],
    });
    engine.inline = { images: { 'logo@x': PNG }, missing: ['1.3'] };
    renderViewer();
    await waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain(PNG));
    const doc = frame().getAttribute('srcdoc');
    expect(doc).not.toContain('cid:logo');
    // Not on the phone yet and no scheme to load it by (no shell): its reference stays, and the
    // page fetches nothing.
    expect(doc).toContain('cid:chart@x');
    expect(engine.calls).toContainEqual(['mobile.message.inlineImages', { accountId: 'a1', folder: 'INBOX', uid: 7 }]);
    expect(engine.calls.filter(([m]) => m === 'mobile.attachment.fetch')).toEqual([]);
    // The drawn image is no chip; the others still are.
    expect(screen.queryByText('logo.png')).toBeNull();
    expect(screen.getByText('chart.png')).toBeTruthy();
    expect(screen.getByText('report.pdf')).toBeTruthy();
    // Remote images stay blocked by the CSP.
    expect(doc).toContain("img-src data: cid:;");
  });

  // iOS WKWebView drops a second srcdoc change made while the first one loads, so the frame
  // keeps the broken cid: version: the images must arrive in a fresh frame, not a changed one.
  it('inline images that arrive after the body are drawn in a new frame', async () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';
    engine.reply = body({
      html: '<p>Logo <img src="cid:logo@x"></p>',
      attachments: [{ section: '1.2', filename: 'logo.png', mime: 'image/png', size: 90, contentId: '<logo@x>', kind: 'file' }],
    });
    let answer;
    engine.inline = new Promise((resolve) => { answer = resolve; });
    renderViewer();
    await waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('cid:logo@x'));
    const first = frame();
    await act(async () => { answer({ images: { 'logo@x': PNG }, missing: [] }); });
    await waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain(PNG));
    expect(frame()).not.toBe(first);
  });

  // An image not on the phone loads inside the frame by itself, through the shell's scheme: the
  // page fetches nothing and the frame never changes as images arrive (each one used to put the
  // mail in a new frame, reloading it and losing a pinch zoom, or waited for the others).
  it('an inline image not on the phone loads in place by its own URL, and the frame never changes for it', async () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';
    const part = (section, cid) => ({ section, filename: `${cid}.png`, mime: 'image/png', size: 90, contentId: `<${cid}@x>`, kind: 'file' });
    window.__TAURI__ = { core: { convertFileSrc: (p, proto) => `${proto}://localhost/${encodeURIComponent(p)}` } };
    try {
      engine.reply = body({
        html: '<p><img src="cid:a@x"><img src="cid:b@x"><img src="cid:c@x"></p>',
        attachments: [part('1.2', 'a'), part('1.3', 'b'), part('1.4', 'c')],
      });
      engine.inline = { images: { 'a@x': PNG }, missing: ['1.3', '1.4'], pending: { 'b@x': 'tok-b', 'c@x': 'tok-c' } };
      renderViewer();
      await waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('mvpart://localhost/tok-b'));
      const doc = frame().getAttribute('srcdoc');
      expect(doc).toContain(PNG);
      expect(doc).toContain('mvpart://localhost/tok-c');
      expect(doc).toContain('img-src data: cid: mvpart:;');
      expect(doc).not.toMatch(/cid:[abc]@x/);
      await settle();
      const shown = frame();
      expect(engine.calls.filter(([m]) => m === 'mobile.attachment.fetch')).toEqual([]);
      await act(async () => { engine.events['mobile.attachment.done']?.({ jobId: 13 }); });
      await settle();
      expect(frame()).toBe(shown);
      // An image drawn by URL is no chip, as a data: one is not.
      expect(screen.queryByText('b.png')).toBeNull();
    } finally {
      delete window.__TAURI__;
    }
  });

  it('a mail cannot use the inline image scheme itself', async () => {
    window.__TAURI__ = { core: { convertFileSrc: (p, proto) => `${proto}://localhost/${encodeURIComponent(p)}` } };
    try {
      engine.reply = body({ html: '<p><img src="mvpart://localhost/stolen"><img src="http://mvpart.localhost/stolen"><img src="MVPART://localhost/x"></p>' });
      renderViewer();
      await waitFor(() => expect(frame()).toBeTruthy());
      const doc = frame().getAttribute('srcdoc');
      const body0 = doc.slice(doc.indexOf('</head>'));
      expect(body0).not.toMatch(/mvpart/i);
    } finally {
      delete window.__TAURI__;
    }
  });

  // A frame whose document changes (here the text size) loads again. On the same frame that load
  // counted as a tap on a guarded link and reloaded the mail once more: a new document is a new frame.
  it('a changed document is a new frame, and its load reloads nothing', async () => {
    renderViewer();
    await waitFor(() => expect(frame()).toBeTruthy());
    await settle();
    const first = frame();
    const before = first.getAttribute('srcdoc');
    act(() => { useMobileStore.setState((st) => ({ prefs: { ...st.prefs, textScale: 1.5 } })); });
    await settle();
    expect(frame().getAttribute('srcdoc')).not.toBe(before);
    // A new frame for the new document, so the load count starts again with it.
    expect(frame()).not.toBe(first);
    expect(document.querySelector('[data-mv-link-sheet]')).toBeNull();
    act(() => { useMobileStore.setState((st) => ({ prefs: { ...st.prefs, textScale: 1 } })); });
  });

  it('an error shows the reason and retries', async () => {
    engine.reply = Object.assign(new Error('HOST_UNREACHABLE'), { code: 'INTERNAL' });
    renderViewer();
    const alert = await screen.findByRole('alert');
    // One sentence from one key, the reason interpolated: no two strings glued by a space.
    expect(alert.querySelector('p').textContent).toBe(t('mobile.viewer.loadFailed', { reason: t('mobile.error.HOST_UNREACHABLE') }));
    expect(alert.querySelector('p').textContent).toContain(t('mobile.error.HOST_UNREACHABLE'));
    expect(alert.querySelector('p').textContent).not.toContain('{{');
    engine.reply = body();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('common.retry') })); });
    await waitFor(() => expect(frame()).toBeTruthy());
    expect(bodyCalls()).toHaveLength(2);
  });

  it('ignores a reply that lands after the viewer closed', async () => {
    let resolve;
    engine.reply = () => new Promise((r) => { resolve = r; });
    const { unmount } = renderViewer();
    unmount();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => { resolve(body()); });
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('has a back control at least 44px tall that closes, marked for the perf probe', () => {
    const onClose = vi.fn();
    renderViewer({ onClose });
    const back = screen.getByRole('button', { name: t('common.back') });
    expect(back.hasAttribute('data-mv-viewer-close')).toBe(true);
    // BackButton: Button's touch icon size, a 44px square (min-w-11 min-h-11).
    expect(back.className).toMatch(/(^|\s)min-h-11(\s|$)/);
    expect(back.className).toMatch(/(^|\s)min-w-11(\s|$)/);
    fireEvent.click(back);
    expect(onClose).toHaveBeenCalled();
  });
});

describe('header alignment', () => {
  it('the tag chips and the field strip start where the header text does; the label sheet lines them up with its title', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readFileSync(resolve(process.cwd(), 'src/mobile/mobile.css'), 'utf8');
    const margins = (sel) => [...css.matchAll(new RegExp(`(?:^|\\n)${sel.replace(/[.>]/g, '\\$&')} \\{([^}]*)\\}`, 'g'))]
      .map((m) => m[1].match(/(?:^|[\s;])margin(?:-inline)?:\s*([^;]+)/)?.[1]?.trim()).filter(Boolean);
    // `.mv-viewer__top` pads 16px already: no second inset.
    expect(margins('.local-mail-labels.mv-viewer__tags')).toEqual(['4px 0 0']);
    expect(margins('.field-strip.mv-viewer__fields')).toEqual(['6px 0 0']);
    // The sheet pads 8px and its title 8px more.
    expect(margins('.mv-sheet > .local-mail-labels.mv-viewer__tags')).toEqual(['8px']);
  });
});
