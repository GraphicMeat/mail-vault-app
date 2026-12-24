/**
 * E2E Test: the reading pane has ONE vertical scroll view
 *
 * Reported (again) as two scrollbars side by side in the message: the pane's
 * own and a second one inside the email. The frame is sized to its document, so
 * the document should never scroll by itself. A mail sized to the window
 * (`min-height: 100vh`, a very common newsletter wrapper) breaks that: it is
 * measured against the frame's floor height, the frame grows to that, and the
 * mail grows again to fill the taller frame. It lands a few px taller than the
 * frame it was sized to, and the frame document scrolls inside the pane.
 *
 * jsdom cannot lay anything out (the unit suite proves the helper's logic with
 * a fake frame), so this proves it against the real webview:
 *
 *   - POSITIVE CONTROL: the viewport-bound mail really overflows its frame, so
 *     the assertions below cannot pass vacuously
 *   - the frame document is not a user scroller (overflow hidden, not
 *     auto / scroll / visible-that-overflows)
 *   - exactly one element between the frame and the window scrolls: the pane
 *
 * Harness facts: the one HTML message of account 1 is opened, then its body is
 * swapped through `window.__MAIL_STORE__` (VITE_E2E build) so the real
 * EmailViewer lays out a mail this suite's mock IMAP server does not carry.
 * `expect(value, 'message')` throws in this runner: explanations are comments.
 */

import { waitForApp, waitForEmails, switchToFolder } from './helpers.js';
import { HTML_QUOTED_SUBJECT } from './mockImap.js';

const VH_MARKER = 'mv-vh-wrapper';
const VH_BODY = `<div id="${VH_MARKER}" style="min-height:100vh">`
  + '<p>Gerbiamas kliente,</p><p>Sio laisko priede siunciame mokejimo pranesima.</p>'
  + '<p>Pagarbiai</p></div>';

/** Open the HTML message, then wait for its frame to be laid out. */
async function openHtmlMessage() {
  const clicked = await browser.execute((subject) => {
    for (const row of document.querySelectorAll('[data-testid="email-row"]')) {
      if ((row.textContent || '').includes(subject) && row.offsetHeight > 0) {
        row.click();
        return true;
      }
    }
    return false;
  }, HTML_QUOTED_SUBJECT);
  expect(clicked).toBe(true);
  await waitForFrame((f) => f.frameHeight > 0 && f.hasText);
}

/** Replace the open message's HTML, the way a different mail would arrive. */
async function showBody(html) {
  await browser.execute((body) => {
    const store = window.__MAIL_STORE__;
    store.setState({ selectedEmail: { ...store.getState().selectedEmail, html: body } });
  }, html);
}

/** What the frame looks like right now, or null before it exists. */
function readFrame() {
  return browser.execute((marker) => {
    const iframe = document.querySelector('iframe[sandbox]');
    if (!iframe) return null;
    let doc;
    try { doc = iframe.contentDocument; } catch { return null; }
    if (!doc || !doc.documentElement) return null;
    const root = doc.documentElement;
    const scrolls = (el) => {
      const cs = getComputedStyle(el);
      return ['auto', 'scroll'].includes(cs.overflowY);
    };
    // Everything between the frame and the window that a user can scroll
    // vertically. The frame's own root counts when it is auto|scroll, or
    // visible (which the viewport treats as auto) and really overflowing.
    const rootCs = doc.defaultView.getComputedStyle(root);
    const rootScrolls = ['auto', 'scroll'].includes(rootCs.overflowY)
      || (rootCs.overflowY === 'visible' && root.scrollHeight > root.clientHeight + 1);
    const ancestors = [];
    for (let el = iframe.parentElement; el; el = el.parentElement) {
      if (scrolls(el)) ancestors.push(el.className);
    }
    return {
      hasText: !!doc.body?.innerText.trim(),
      hasMarker: !!doc.getElementById(marker),
      frameHeight: Math.round(iframe.getBoundingClientRect().height),
      rootOverflowY: rootCs.overflowY,
      docOverflowsFrame: root.scrollHeight > root.clientHeight + 1,
      scrollViews: (rootScrolls ? 1 : 0) + ancestors.length,
    };
  }, VH_MARKER);
}

async function waitForFrame(ready, timeoutMsg = 'email frame never settled') {
  await browser.waitUntil(async () => {
    const f = await readFrame();
    return !!f && ready(f);
  }, { timeout: 30_000, interval: 250, timeoutMsg });
  // The sizer is observer-driven; give the last pass a beat to land.
  await browser.pause(800);
}

/** Click the first visible element at `selector` that holds `text`, once it is there. */
async function click(selector, text) {
  await browser.waitUntil(() => browser.execute((at, wanted) => {
    const hit = [...document.querySelectorAll(at)].find((el) => el.offsetHeight > 0 && (el.textContent || '').includes(wanted));
    hit?.click();
    return !!hit;
  }, selector, text), { timeout: 30_000, interval: 300, timeoutMsg: `${text} not found` });
}

/** The theme toggled twice, `rounds` times, on the mail scrolled to 600 in the frame at `selector`. */
async function toggleTwice(selector, { rounds, inside }) {
  await browser.execute((count, selector) => {
    window.__THEME_RUN__ = null;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const store = window.__SETTINGS_STORE__;
    const frame = document.querySelector(selector);
    const theme = () => frame.contentDocument?.documentElement?.dataset.mvTheme;
    const build = (text) => text?.match(/script-src 'nonce-[^']+'/)?.[0];
    const live = () => frame.contentDocument?.querySelector('meta[http-equiv]')?.content;
    const long = (el) => el.scrollHeight > el.clientHeight + 700;
    let pane = frame.parentElement;
    while (pane && !(['auto', 'scroll'].includes(getComputedStyle(pane).overflowY) && long(pane))) pane = pane.parentElement;
    // No pane around it scrolls: the frame scrolls inside itself, in whichever document it shows.
    const inside = !pane && long(frame.contentDocument.documentElement);
    const scroller = () => pane || frame.contentDocument.documentElement;
    let writes = 0;
    let onWrite = () => {};
    const seen = new MutationObserver((records) => { writes += records.length; onWrite(); });
    seen.observe(frame, { attributes: true, attributeFilter: ['srcdoc'] });
    const change = (to) => new Promise((resolve) => {
      onWrite = resolve;
      store.setState({ emailViewerTheme: to });
    });
    const settled = async (ms) => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        if (live() === build(frame.getAttribute('srcdoc')) && frame.contentDocument.readyState === 'complete') return true;
        await sleep(10);
      }
      return false;
    };
    (async () => {
      const out = { inside, pairs: 0, wrong: [], moved: [], again: 0, sameFrame: true };
      await change(theme() === 'dark' ? 'light' : 'dark');
      await settled(3000);
      await sleep(300);
      scroller().scrollTop = 600;
      out.start = scroller().scrollTop;
      const gaps = [0, 1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30];
      for (let i = 0; i < count; i++) {
        const last = theme();
        writes = 0;
        await change(last === 'dark' ? 'light' : 'dark');
        await sleep(gaps[i % gaps.length]);
        await change(last);
        if (writes === 2) out.pairs++;
        const ok = await settled(2000);
        await sleep(60);
        if (!ok || theme() !== last || !frame.contentDocument.body.innerText.includes('Pabaiga')) {
          out.wrong.push({ i, gap: gaps[i % gaps.length], want: last, got: theme() || 'blank' });
          // Start the next pair from a settled document.
          await change(last === 'dark' ? 'light' : 'dark');
          await settled(3000);
        }
        if (writes > 2) out.again++;
        if (Math.abs(scroller().scrollTop - 600) > 1) { out.moved.push({ i, top: scroller().scrollTop }); scroller().scrollTop = 600; }
        out.sameFrame &&= document.querySelector(selector) === frame;
      }
      seen.disconnect();
      store.setState({ emailViewerTheme: 'system' });
      return out;
    })().then((out) => { window.__THEME_RUN__ = out; }, (e) => { window.__THEME_RUN__ = { failed: String(e?.stack || e) }; });
  }, rounds, selector);
  await browser.waitUntil(() => browser.execute(() => !!window.__THEME_RUN__), { timeout: 300_000, interval: 500, timeoutMsg: 'theme run never ended' });
  const run = await browser.execute(() => window.__THEME_RUN__);
  console.log('[theme run]', JSON.stringify(run));
  expect(run.failed).toBe(undefined);
  // Controls: the reader was scrolled, and every round really wrote two documents.
  expect(run.start).toBe(600);
  expect(run.inside).toBe(inside);
  expect(run.pairs).toBe(rounds);
  expect(run.sameFrame).toBe(true);
  expect(run.wrong).toEqual([]);
  expect(run.moved).toEqual([]);
}

describe('Connected viewer single scroll view', function () {
  this.timeout(90_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    // A launch opens All Inboxes; the fixtures are in luke's INBOX.
    await switchToFolder('luke@mock.test', 'INBOX');
    await openHtmlMessage();
  });

  it('has one scroll view for an ordinary HTML message', async function () {
    const f = await readFrame();
    expect(f).not.toBe(null);
    expect(f.docOverflowsFrame).toBe(false);
    // The pane, and nothing inside it.
    expect(f.scrollViews).toBe(1);
  });

  it('has one scroll view for a mail sized to the window height', async function () {
    await showBody(VH_BODY);
    await waitForFrame((f) => f.hasMarker, 'viewport-bound mail never rendered');

    const f = await readFrame();
    // Positive control: this mail really is taller than the frame it was sized
    // to. If it were not, the assertions below would pass for any build.
    expect(f.docOverflowsFrame).toBe(true);
    // The frame document must not be scrollable by the user, however much it
    // overflows: the pane is the one scroller.
    expect(f.rootOverflowY).toBe('hidden');
    expect(f.scrollViews).toBe(1);
  });

  it('keeps the lock after the next message swaps the document in', async function () {
    await showBody(VH_BODY.replace('Pagarbiai', 'Su pagarba'));
    await waitForFrame((f) => f.hasMarker, 'second viewport-bound mail never rendered');
    const f = await readFrame();
    expect(f.rootOverflowY).toBe('hidden');
    expect(f.scrollViews).toBe(1);
  });

  // WKWebView drops a document given to a frame that still loads the one before: the reader stayed
  // blank for one swap in three.
  it('shows every next message, not a blank one', async function () {
    for (let i = 0; i < 15; i++) {
      const text = `Laiskas numeris ${i}.`;
      await showBody(VH_BODY.replace('Pagarbiai', text));
      await browser.waitUntil(() => browser.execute((want) => !!document.querySelector('iframe[sandbox]')
        ?.contentDocument?.body?.innerText.includes(want), text), { timeout: 5000, interval: 50, timeoutMsg: `body ${i} never rendered` });
    }
  });

  // The same drop with no scan between: the theme toggled twice on an open mail. The second write is
  // timed from the first one itself, as the window is a few ms wide. Read from the live document: the
  // attribute holds the last one either way.
  it('ends on the last of two quick theme changes, where the reader had scrolled to', async function () {
    await showBody(`<div>${'<p>Eilute ilgame laiske.</p>'.repeat(150)}<p>Pabaiga</p></div>`);
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('iframe[sandbox]')
      ?.contentDocument?.body?.innerText.includes('Pabaiga')), { timeout: 10_000, timeoutMsg: 'long body never rendered' });
    await browser.pause(800);
    await toggleTwice('iframe[sandbox]', { rounds: 120, inside: false });
  }).timeout(330_000);

  // The full view's frame is as tall as its window and scrolls inside itself: each new document
  // starts at the top, and has to be put back where the reader was.
  it('keeps the place in the full view, which scrolls inside its frame, over two quick theme changes', async function () {
    await browser.execute(() => {
      window.__FULL_MAIL__ = window.__MAIL_STORE__.getState().selectedEmail;
      window.__SETTINGS_STORE__.setState({ viewStyle: 'chat' });
    });
    await click('[data-testid="sender-row"]', 'Quoting Sender');
    await click('.chat-content-column [role="row"], .chat-content-column [role="button"]:not([data-testid="sender-row"])', HTML_QUOTED_SUBJECT);
    await browser.waitUntil(() => browser.execute(() => {
      const bubble = [...document.querySelectorAll('[role="group"]')].find((el) => el.querySelector('iframe'));
      bubble?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return !!bubble;
    }), { timeout: 30_000, interval: 300, timeoutMsg: 'no bubble to open' });
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[role="dialog"] iframe')?.contentDocument?.body?.innerText.trim()),
      { timeout: 30_000, timeoutMsg: 'the full view never drew its mail' });
    await browser.execute((html) => {
      window.__MAIL_STORE__.setState({ selectedEmail: { ...window.__FULL_MAIL__, html } });
    }, `<div>${'<p>Eilute ilgame laiske.</p>'.repeat(150)}<p>Pabaiga</p></div>`);
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[role="dialog"] iframe')
      ?.contentDocument?.body?.innerText.includes('Pabaiga')), { timeout: 10_000, timeoutMsg: 'long body never rendered' });
    await browser.pause(800);
    await toggleTwice('[role="dialog"] iframe', { rounds: 120, inside: true });
  }).timeout(330_000);
});
