/**
 * E2E Test: HTML email rendering (iframe background + frame sizing)
 *
 * Covers two regressions that only appear on the iframe path, which plain-text
 * mock mail never reaches:
 *
 * 1. Dark Reader ran with `contrast: 90`, which pulled its configured
 *    background (#0a0a0f, the app's --mail-bg) toward mid-grey. Every HTML
 *    message then sat in a visibly lighter box while plain-text mail in the
 *    same thread did not.
 * 2. The frame auto-size measured `documentElement.scrollHeight`, which is
 *    never smaller than the frame's own viewport — so each of the four
 *    re-measures read back the current height and added the padding again,
 *    leaving dead space under a folded quote. Expanding a quote in the
 *    single-email viewer also did nothing, because only thread view listened
 *    for the frame's resize message.
 *
 * 3. Dark Reader overrides inline styles from a stylesheet rule, which an
 *    `!important` in the element's own style attribute outranks. A newsletter
 *    heading carrying `color: … !important` therefore stayed black on the dark
 *    background — invisible. buildEmailIframeHtml now drops the priority from
 *    colour declarations (dark only), so DR wins.
 *
 * 4. Folding only ever looked for a wrapper (`blockquote`, `.gmail_quote`, …).
 *    Fastmail replying to its own message writes the attribution as a plain
 *    <div> and leaves the quoted mail as its SIBLINGS, so the whole quote
 *    rendered inline under the reply with nothing to collapse it.
 *
 * The fixture is the newest message in account 1's INBOX (see
 * `htmlQuotedMessage` in mockImap.js). It carries both quote shapes.
 */

import { clickReaderAction } from './readerBar.js';
import { waitForApp, waitForEmails, switchToFolder, openSettings, closeSettings, clickSettingsNav } from './helpers.js';
import {
  HTML_QUOTED_SUBJECT, DARK_HEADING_ID, DARK_BRAND_LINK_ID,
  FLAT_QUOTE_HEADER_ID, FLAT_QUOTE_MARKER,
  OWN_DARK_CARD_ID, OWN_DARK_TEXT_ID, OWN_DARK_CARD_BG,
} from './mockImap.js';

/** WCAG contrast ratio between two computed `rgb(...)` strings. */
function contrast(a, b) {
  const lum = (c) => {
    const [r, g, bl] = (c.match(/\d+/g) || [0, 0, 0]).map(Number).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Everything the assertions need, read from inside the email iframe. */
async function readFrame() {
  return browser.execute((headingId, brandLinkId, ownCardId, ownTextId) => {
    const iframe = document.querySelector('iframe[sandbox]');
    if (!iframe) return null;
    let doc;
    try {
      doc = iframe.contentDocument;
    } catch {
      return null;
    }
    if (!doc || !doc.body) return null;
    const quotes = [...doc.querySelectorAll('[data-quote-folded]')];
    const hex = getComputedStyle(document.documentElement)
      .getPropertyValue('--mail-bg').trim().replace('#', '');
    const rgb = hex.length === 6
      ? `rgb(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4, 6), 16)})`
      : '';
    // Perceived lightness 0..1 of a computed `rgb(...)` colour.
    const luminance = (color) => {
      const [r, g, b] = (color.match(/\d+/g) || [0, 0, 0]).map(Number);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    const heading = doc.getElementById(headingId);
    const brand = doc.getElementById(brandLinkId);
    const headingStyle = heading ? getComputedStyle(heading) : null;
    const brandChannels = brand
      ? (getComputedStyle(brand).color.match(/\d+/g) || []).map(Number)
      : [];
    // Dark Reader paints a coarse fallback sheet first and swaps it for the
    // per-element analysis once the document is ready and visible. Report
    // which pass produced these colours so an assertion can't read the
    // fallback's flattened text colour as proof of anything.
    const fallback = doc.querySelector('.darkreader--fallback');
    const ownCard = doc.getElementById(ownCardId);
    const ownText = doc.getElementById(ownTextId);
    return {
      // The mail's own dark-mode block, and whether the frame let it match.
      framePrefersDark: !!iframe.contentWindow?.matchMedia?.('(prefers-color-scheme: dark)').matches,
      ownDarkFound: !!ownCard && !!ownText,
      ownDarkCardBg: ownCard ? getComputedStyle(ownCard).backgroundColor : '',
      ownDarkTextColor: ownText ? getComputedStyle(ownText).color : '',
      // The mail's OWN stylesheet as it reached the frame. Dark Reader's sheets
      // carry the class and are excluded: this is what the sender shipped.
      mailOwnCss: [...doc.body.querySelectorAll('style:not(.darkreader)')]
        .map((s) => s.textContent).join('\n'),
      themeTag: doc.documentElement.getAttribute('data-mv-theme'),
      drFallbackActive: !!fallback && fallback.textContent.length > 0,
      drInlineOverrides: doc.querySelectorAll('[data-darkreader-inline-color]').length,
      headingFound: !!heading,
      headingColor: headingStyle ? headingStyle.color : '',
      headingLuminance: headingStyle ? luminance(headingStyle.color) : -1,
      headingWeight: headingStyle ? headingStyle.fontWeight : '',
      brandFound: !!brand,
      brandColor: brand ? getComputedStyle(brand).color : '',
      brandChannels,
      frameHeight: Math.round(iframe.getBoundingClientRect().height),
      contentHeight: doc.body.scrollHeight,
      bodyBg: getComputedStyle(doc.body).backgroundColor,
      appBg: rgb,
      quotes: quotes.length,
      quotesHidden: quotes.length > 0 && quotes.every((q) => q.style.display === 'none'),
      hasToggle: quotes.length > 0 && !!quotes[0].previousElementSibling,
    };
  }, DARK_HEADING_ID, DARK_BRAND_LINK_ID, OWN_DARK_CARD_ID, OWN_DARK_TEXT_ID);
}

/** The system's dark look for this window, as a dark Mac gives it, or its own again. */
const systemDark = (dark) => browser.executeAsync((on, done) => {
  window.__TAURI__.core.invoke('e2e_system_dark', { dark: on }).then(() => done(null), e => done(String(e)));
}, dark);

/** Press the reading pane's Light/Dark action and wait for the reload. */
async function toggleEmailTheme(want) {
  expect((await readFrame()).themeTag).not.toBe(want); // it is a toggle
  if (!(await clickReaderAction('theme'))) return false;
  // srcDoc differs per theme, so the frame reloads; wait for the new document.
  await browser.waitUntil(async () => {
    const f = await readFrame();
    return !!f && f.themeTag === want && f.ownDarkFound;
  }, { timeout: 15_000, interval: 250, timeoutMsg: `frame never re-rendered as ${want}` });
  return true;
}

/** Click the fold toggle sitting in front of the first quote. */
async function clickQuoteToggle() {
  const clicked = await browser.execute(() => {
    const iframe = document.querySelector('iframe[sandbox]');
    const quote = iframe?.contentDocument?.querySelector('[data-quote-folded]');
    const toggle = quote?.previousElementSibling;
    if (!toggle) return false;
    toggle.click();
    return true;
  });
  // The toggle posts its new height to the host, which resizes the frame.
  await browser.pause(400);
  return clicked;
}

/**
 * Make Dark Reader run its per-element pass.
 *
 * DR paints a coarse fallback sheet (`html, body, body :not(iframe) { color: …
 * !important }`) and only replaces it with the per-element analysis once the
 * document is both ready and *visible*. A runner with no attached display
 * reports the window as hidden forever, so DR would stay on the fallback — and
 * the fallback's blanket colour hides exactly the bug these assertions are
 * about. Report visible inside the frame and let DR's own listener re-run.
 * On a runner with a display this is a no-op; the document is visible already.
 */
async function forceDarkReaderPass() {
  await browser.execute(() => {
    const win = document.querySelector('iframe[sandbox]')?.contentWindow;
    if (!win) return;
    const doc = win.document;
    Object.defineProperty(doc, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(doc, 'visibilityState', { get: () => 'visible', configurable: true });
    doc.dispatchEvent(new win.Event('visibilitychange'));
  });
  await browser.waitUntil(async () => {
    const f = await readFrame();
    return !!f && f.drFallbackActive === false && f.drInlineOverrides > 0;
  }, {
    timeout: 20_000,
    interval: 250,
    timeoutMsg: 'Dark Reader never got past its fallback sheet',
  });
}

/**
 * How far above `body.scrollHeight` the frame may legitimately sit.
 *
 * The sizer measures the ROOT box with the frame collapsed, so it covers the
 * 16px of `html` padding at each end that the body box does not, plus its own
 * 8px pad — and it rounds a fractional root box up, or a frame a quarter-pixel
 * short of its content grows a scrollbar over it.
 */
const FRAME_SLACK = 16 + 16 + 8 + 1;

describe('HTML email rendering', function () {
  this.timeout(90_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    // A dark Mac: the reports were made on one, and the runner's may be set to light.
    expect(await systemDark(true)).toBe(null);
    // Every colour below is about the dark theme; the app follows the system's until one is picked.
    await openSettings();
    expect(await clickSettingsNav('Appearance')).toBe(true);
    await browser.waitUntil(() => browser.execute(() => {
      document.querySelector('[data-testid="settings-content"] button[aria-label="Dark"]')?.click();
      return document.documentElement.getAttribute('data-theme') === 'dark';
    }), { timeout: 10_000, interval: 300, timeoutMsg: 'Settings never put the app in the dark theme' });
    await closeSettings();
    // A launch opens All Inboxes; the fixtures are in luke's INBOX.
    await switchToFolder('luke@mock.test', 'INBOX');

    // Open the one HTML message. It is the newest in account 1's INBOX, but
    // match on the subject rather than trusting row order.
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

    // Wait for the iframe to exist, be laid out, and have Dark Reader applied
    // (its inline script runs during load, so a white body means not yet).
    await browser.waitUntil(async () => {
      const f = await readFrame();
      return !!f && f.frameHeight > 0 && f.bodyBg !== 'rgb(255, 255, 255)';
    }, {
      timeout: 30_000,
      interval: 500,
      timeoutMsg: 'Email iframe never rendered a themed body',
    });

    // The last auto-size pass fires 1s after load; let it land before measuring.
    await browser.pause(2000);

    // Colour assertions must read DR's per-element pass, not its fallback.
    await forceDarkReaderPass();
  });

  after(async function () { await systemDark(false); });

  it('renders the HTML body in an iframe with the quote folded away', async function () {
    // Positive control: without a folded quote every height assertion below
    // would pass vacuously.
    const frame = await readFrame();
    expect(frame).not.toBe(null);
    expect(frame.quotes).toBeGreaterThan(0);
    expect(frame.quotesHidden).toBe(true);
    expect(frame.hasToggle).toBe(true);
  });

  it('folds a quote that has no blockquote to select', async function () {
    // Fastmail writes the attribution as a plain <div> and leaves the quoted
    // mail as its siblings. The selector list saw nothing to fold, so the whole
    // quoted message rendered inline under the reply.
    const flat = await browser.execute((headerId, needle) => {
      const doc = document.querySelector('iframe[sandbox]')?.contentDocument;
      if (!doc || !doc.body) return null;
      const header = doc.getElementById(headerId);
      const toggle = header ? header.nextElementSibling : null;
      return {
        headerFound: !!header,
        // The attribution stays readable — only what follows it is put away.
        headerShown: !!header && header.offsetHeight > 0,
        toggleAfterHeader: !!toggle && toggle.dataset.quoteToggle === 'true',
        quotedVisible: (doc.body.innerText || '').includes(needle),
        folded: doc.querySelectorAll('[data-quote-folded]').length,
      };
    }, FLAT_QUOTE_HEADER_ID, FLAT_QUOTE_MARKER);

    expect(flat).not.toBe(null);
    expect(flat.headerFound).toBe(true);
    expect(flat.headerShown).toBe(true);
    expect(flat.toggleAfterHeader).toBe(true);
    expect(flat.quotedVisible).toBe(false);
    // Both quotes in this message: the blockquote one and the flat one.
    expect(flat.folded).toBe(2);

    // And it opens on its own toggle, without touching the blockquote's.
    const opened = await browser.execute((headerId, needle) => {
      const doc = document.querySelector('iframe[sandbox]')?.contentDocument;
      const toggle = doc.getElementById(headerId).nextElementSibling;
      toggle.click();
      return (doc.body.innerText || '').includes(needle);
    }, FLAT_QUOTE_HEADER_ID, FLAT_QUOTE_MARKER);
    expect(opened).toBe(true);

    // Put it back: the height assertions below measure a fully folded message.
    await browser.execute((headerId) => {
      document.querySelector('iframe[sandbox]').contentDocument
        .getElementById(headerId).nextElementSibling.click();
    }, FLAT_QUOTE_HEADER_ID);
    await browser.pause(400);
  });

  it('renders on the app background, not a lighter box', async function () {
    const frame = await readFrame();
    expect(frame.appBg).toMatch(/^rgb\(/);
    expect(frame.bodyBg).toBe(frame.appBg);
  });

  it('lightens a heading that declares its colour !important', async function () {
    const frame = await readFrame();
    // Positive control: the probe has to be in the rendered body at all.
    expect(frame.headingFound).toBe(true);
    // Pre-fix this was rgb(0, 0, 0) — the inline !important outranked Dark
    // Reader's override sheet and the heading vanished into the background.
    expect(frame.headingLuminance).toBeGreaterThan(0.5);
    // Only colour priorities are dropped; layout !importants stay.
    expect(frame.headingWeight).toBe('600');
  });

  it('keeps a brand colour that did not ask for !important', async function () {
    const frame = await readFrame();
    expect(frame.brandFound).toBe(true);
    // Dark Reader's fallback pass flattens every colour to the scheme text
    // colour; its per-element pass is the one that preserves hue. Assert on
    // the real pass only, and fail loudly if it never ran.
    expect(frame.drFallbackActive).toBe(false);
    expect(frame.drInlineOverrides).toBeGreaterThan(0);
    // #e6375a, darkened by DR: still recognisably red, not flattened to grey.
    const [r, g, b] = frame.brandChannels;
    expect(r).toBeGreaterThan(g + 40);
    expect(r).toBeGreaterThan(b + 40);
  });

  it('sizes the frame to its content instead of ratcheting taller', async function () {
    const frame = await readFrame();
    // 300 is the viewer's minimum height; above that the frame must track the
    // content. The pre-fix ratchet added 32px per measurement pass.
    expect(frame.frameHeight).toBeLessThanOrEqual(Math.max(frame.contentHeight + FRAME_SLACK, 300));
  });

  it('never lets the mail\'s own dark-mode CSS paint over it', async function () {
    // `<meta name="color-scheme" content="light">` does not stop
    // `@media (prefers-color-scheme: dark)` matching — that reads the OS. On a
    // dark Mac the fixture's block painted its card #171717 while its text
    // stayed #0d0d0d, and Dark Reader had no light design left to invert.
    const frame = await readFrame();
    expect(frame.ownDarkFound).toBe(true);
    // The system is what that query reads, and `before` made it dark — so the
    // block would match if it still said `prefers-color-scheme`.
    expect(frame.framePrefersDark).toBe(true);
    // Positive control: the block is still in the mail, declarations intact.
    expect(frame.mailOwnCss).toContain('#171717');
    expect(frame.mailOwnCss).not.toMatch(/prefers-color-scheme\s*:\s*dark/i);
    expect(frame.ownDarkCardBg).not.toBe(OWN_DARK_CARD_BG);
    expect(contrast(frame.ownDarkTextColor, frame.ownDarkCardBg)).toBeGreaterThan(4.5);
  });

  it('keeps the mail readable when it is rendered light inside a dark app', async function () {
    // The reported shape: app dark, this message toggled to Light, so no Dark
    // Reader at all — nothing to rescue the mail from its own dark block.
    expect(await toggleEmailTheme('light')).toBe(true);
    const light = await readFrame();
    expect(light.ownDarkCardBg).not.toBe(OWN_DARK_CARD_BG);
    expect(contrast(light.ownDarkTextColor, light.ownDarkCardBg)).toBeGreaterThan(4.5);

    // Put the frame back the way the other assertions expect it.
    expect(await toggleEmailTheme('dark')).toBe(true);
    await forceDarkReaderPass();
  });

  it('resizes when the quote is expanded and collapsed', async function () {
    const before = await readFrame();

    expect(await clickQuoteToggle()).toBe(true);
    const expanded = await readFrame();
    expect(expanded.quotesHidden).toBe(false);
    // The fixture's quote is 24 paragraphs — far more than any measuring slack.
    expect(expanded.frameHeight).toBeGreaterThan(before.frameHeight + 200);
    expect(expanded.frameHeight).toBeLessThanOrEqual(expanded.contentHeight + FRAME_SLACK);

    expect(await clickQuoteToggle()).toBe(true);
    const collapsed = await readFrame();
    expect(collapsed.quotesHidden).toBe(true);
    expect(Math.abs(collapsed.frameHeight - before.frameHeight)).toBeLessThanOrEqual(12);
  });
});
