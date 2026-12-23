/**
 * E2E: tracking pixels — seen by everyone, removed for subscribers.
 *
 * The feature makes two claims and only the real app can settle either one,
 * because both are about the document that actually reaches the renderer:
 *
 *   free    — the beacon is still in the frame, and the glyph says so.
 *   premium — the beacon is GONE from the frame, the real image is not, and
 *             the glyph changes to the blocked symbol.
 *
 * Asserting the store's `_trackerInfo` would pass in both directions: the
 * summary is written by detection, which runs for everyone. What separates the
 * two states is the srcDoc handed to the iframe, so that is what is read here.
 *
 * Fixture: `trackerMessage` in mockImap.js — a newsletter carrying one real
 * image (480×120) and one Mailchimp open beacon (1×1, display:none).
 */

import { waitForApp, waitForEmails, closeSettings, switchToFolder } from './helpers.js';
import { setPremium, openTab, settingsText } from './mockBilling.js';
import {
  TRACKER_SUBJECT,
  TRACKER_BODY_MARKER,
  TRACKER_PIXEL_URL,
  TRACKER_VENDOR,
  TRACKER_REAL_IMAGE,
} from './mockImap.js';

/** The document the viewer hands its iframe, read off the srcdoc attribute. */
const frameSource = () => browser.execute(() => {
  const frame = document.querySelector('iframe[sandbox]');
  return frame ? (frame.getAttribute('srcdoc') || '') : '';
});

/** The tracker glyph inside the LIST, ignoring the one in the reading pane. */
const rowGlyph = (subject) => browser.execute((needle) => {
  const row = [...document.querySelectorAll('[data-testid="email-row"]')]
    .find((r) => r.offsetHeight > 0 && (r.innerText || '').includes(needle));
  if (!row) return null;
  const el = row.querySelector('[data-testid="tracker-alert-icon"]');
  return el ? { blocked: el.getAttribute('data-blocked'), title: el.getAttribute('title') } : null;
}, subject);

/** The tracker glyph as the row/viewer renders it, or null. */
const glyph = () => browser.execute(() => {
  const el = document.querySelector('[data-testid="tracker-alert-icon"]');
  if (!el) return null;
  return { blocked: el.getAttribute('data-blocked'), title: el.getAttribute('title') };
});

const clickRow = (subject) => browser.execute((needle) => {
  const row = [...document.querySelectorAll('[data-testid="email-row"]')]
    .find((r) => r.offsetHeight > 0 && (r.innerText || '').includes(needle));
  if (!row) return false;
  row.click();
  return true;
}, subject);

/** Open the message and wait until its body is the one on screen. */
async function openTrackerMessage() {
  await browser.waitUntil(async () => clickRow(TRACKER_SUBJECT), {
    timeout: 60_000,
    interval: 1000,
    timeoutMsg: `row "${TRACKER_SUBJECT}" never appeared in the list`,
  });
  await browser.waitUntil(async () => (await frameSource()).includes(TRACKER_BODY_MARKER), {
    timeout: 30_000,
    interval: 400,
    timeoutMsg: 'the newsletter body never reached the iframe',
  });
}

/** Deselect, so the next open rebuilds the frame from scratch. */
const clearSelection = () => browser.execute(() => {
  window.__MAIL_STORE__?.setState?.({ selectedEmail: null, selectedEmailId: null });
});

describe('Tracker blocking', function () {
  this.timeout(240_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    // A launch opens All Inboxes; the fixtures are in luke's INBOX.
    await switchToFolder('luke@mock.test', 'INBOX');
    await setPremium(false);
  });

  after(async function () {
    await closeSettings().catch(() => {});
    await setPremium(false);
  });

  it('leaves the beacon in the document for a free profile, and says so', async function () {
    await openTrackerMessage();

    const html = await frameSource();
    // Positive control first: the body really is the newsletter, so an
    // absent beacon below would mean removal, not an empty frame.
    expect(html).toContain(TRACKER_BODY_MARKER);
    expect(html).toContain(TRACKER_REAL_IMAGE);
    // Free: nothing was stripped. The pixel is still there to fire.
    expect(html).toContain('list-manage.com/track/open.php');
    expect(html).not.toContain('data-mv-tracker-blocked');

    await browser.waitUntil(async () => !!(await glyph()), {
      timeout: 20_000,
      interval: 400,
      timeoutMsg: 'no tracker glyph rendered for a message carrying a beacon',
    });
    const icon = await glyph();
    expect(icon.blocked).toBe('false');
    expect(icon.title).toContain('This email tracks you');
  });

  it('names the tracking vendor when the glyph is clicked', async function () {
    await browser.execute(() => document.querySelector('[data-testid="tracker-alert-icon"]').click());
    await browser.waitUntil(
      async () => browser.execute((v) => (document.body.innerText || '').includes(v), TRACKER_VENDOR),
      { timeout: 15_000, interval: 300, timeoutMsg: `dialog never named ${TRACKER_VENDOR}` },
    );

    const dialog = await browser.execute(() => document.body.innerText || '');
    // A free user is told what it is, what it costs them, and where to go.
    expect(dialog).toContain(TRACKER_VENDOR);
    expect(dialog).toContain('Tracker Blocking is a Premium feature');

    await browser.keys(['Escape']);
  });

  it('keeps the star visible beside the tracker icon without row hover or keyboard focus', async function () {
    const originalWindow = await browser.getWindowSize();
    const original = await browser.execute(() => {
      const settings = window.__SETTINGS_STORE__.getState();
      return { emailListStyle: settings.emailListStyle, listPaneSize: settings.listPaneSize, threadMode: settings.threadMode, layoutMode: settings.layoutMode };
    });
    // Only a starred row draws a star (src/ui/aria/MailCell.jsx).
    const toggleStar = () => browser.execute((subject) => {
      const mail = window.__MAIL_STORE__.getState();
      const row = mail.emails.find((e) => (e.subject || '').includes(subject));
      mail.toggleFlagged(`${mail.activeAccountId}:${mail.activeMailbox}:${row.uid}`);
    }, TRACKER_SUBJECT);
    const starShown = () => browser.execute((subject) => {
      const row = [...document.querySelectorAll('[data-testid="email-row"]')].find(node => node.textContent.includes(subject));
      return row ? !!row.querySelector('.ios-star') : null;
    }, TRACKER_SUBJECT);
    let starred = false;
    try {
      await browser.setWindowSize(1440, 900);
      await browser.waitUntil(async () => (await starShown()) !== null, { timeout: 15000, timeoutMsg: 'the tracker row is not drawn' });
      expect(await starShown()).toBe(false);
      await toggleStar();
      starred = true;
      for (const style of ['default', 'compact']) {
        await browser.execute(style => window.__SETTINGS_STORE__.setState({ emailListStyle: style, listPaneSize: 640, threadMode: 'flat', layoutMode: 'three-column' }), style);
        await browser.waitUntil(() => browser.execute((subject) => {
          const row = [...document.querySelectorAll('[data-testid="email-row"]')].find(node => node.textContent.includes(subject));
          return !!row?.querySelector('[data-testid="tracker-alert-icon"]') && !!row.querySelector('.ios-star');
        }, TRACKER_SUBJECT), { timeout: 15000, timeoutMsg: `Tracker row did not render its star in the ${style} layout` });
        const state = await browser.execute(subject => {
          document.activeElement?.blur();
          const row = [...document.querySelectorAll('[data-testid="email-row"]')].find(node => node.textContent.includes(subject));
          const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, visibility: getComputedStyle(el).visibility, opacity: getComputedStyle(el).opacity }; };
          return { focused: row.matches(':focus-within'), star: box(row.querySelector('.ios-star')),
            tracker: box(row.querySelector('[data-testid="tracker-alert-icon"]')), row: box(row) };
        }, TRACKER_SUBJECT);
        expect(state.focused).toBe(false);
        for (const icon of [state.star, state.tracker]) {
          expect(icon.width).toBeGreaterThan(0);
          expect(icon.height).toBeGreaterThan(0);
          expect(icon.visibility).toBe('visible');
          expect(icon.opacity).toBe('1');
          expect(icon.left).toBeGreaterThanOrEqual(state.row.left);
          expect(icon.right).toBeLessThanOrEqual(state.row.right);
        }
        // Neither covers the other.
        expect(state.star.right <= state.tracker.left || state.tracker.right <= state.star.left
          || state.star.top >= state.tracker.bottom || state.tracker.top >= state.star.bottom).toBe(true);
      }
    } finally {
      if (starred) {
        await toggleStar();
        await browser.waitUntil(async () => (await starShown()) === false, { timeout: 15000, timeoutMsg: 'the row kept its star after it was taken off' });
      }
      await browser.execute(settings => window.__SETTINGS_STORE__.setState(settings), original);
      await browser.setWindowSize(originalWindow.width, originalWindow.height);
    }
  });

  it('sells the feature on its own page, with the before/after and the code', async function () {
    await openTab('Tracker Blocking');
    const text = await settingsText();
    expect(text).toContain('Tracker Blocking is a Premium Feature');
    expect(text).toContain('Before: beacon fires on open');
    expect(text).toContain('After: beacon removed');
    // The upsell has to show the tracking code itself, not just describe it.
    expect(text).toContain('open.php');
    expect(text).toContain('data-mv-tracker-blocked');
    await closeSettings();
  });

  it('strips the beacon out of the rendered document once premium is on', async function () {
    await setPremium(true);
    await clearSelection();
    await openTrackerMessage();

    await browser.waitUntil(async () => (await frameSource()).includes('data-mv-tracker-blocked'), {
      timeout: 30_000,
      interval: 400,
      timeoutMsg: 'the beacon was never replaced by the blocked marker',
    });

    const html = await frameSource();
    expect(html).not.toContain('list-manage.com/track/open.php');
    expect(html).toContain(`data-mv-tracker-blocked="${TRACKER_VENDOR}"`);
    // Only the beacon goes: the message and its real image survive intact.
    expect(html).toContain(TRACKER_BODY_MARKER);
    expect(html).toContain(TRACKER_REAL_IMAGE);
  });

  it('switches the glyph to the blocked symbol', async function () {
    await browser.waitUntil(async () => (await glyph())?.blocked === 'true', {
      timeout: 20_000,
      interval: 400,
      timeoutMsg: `glyph never flipped to blocked: ${JSON.stringify(await glyph())}`,
    });
    expect((await glyph()).title).toContain('Tracking blocked');
  });

  it('gives a subscriber the switch instead of the upsell', async function () {
    await openTab('Tracker Blocking');
    const text = await settingsText();
    expect(text).not.toContain('Tracker Blocking is a Premium Feature');
    expect(text).toContain('Blocking is on');
    await closeSettings();
  });

  it('puts the beacon back when the subscriber turns blocking off', async function () {
    // The switch has to be a real switch — a feature that cannot be turned off
    // is not a setting, and the glyph must stop claiming protection.
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setTrackerBlockingEnabled(false));
    await clearSelection();
    await openTrackerMessage();

    await browser.waitUntil(async () => (await frameSource()).includes('list-manage.com/track/open.php'), {
      timeout: 30_000,
      interval: 400,
      timeoutMsg: 'turning blocking off did not restore the original body',
    });
    expect(await frameSource()).not.toContain('data-mv-tracker-blocked');
    expect((await glyph()).blocked).toBe('false');

    await browser.execute(() => window.__SETTINGS_STORE__.getState().setTrackerBlockingEnabled(true));
  });

  // The list is where the feature is worth anything: a warning that only shows
  // on the message you already opened warns you about nothing. The verdict is
  // written once, by whichever surface rendered the body, and the row reads it
  // back from settings.
  it('leaves the glyph on the row after the message is closed', async function () {
    await setPremium(false);
    await clearSelection();
    await openTrackerMessage();
    await clearSelection();

    await browser.waitUntil(async () => !!(await rowGlyph(TRACKER_SUBJECT)), {
      timeout: 20_000,
      interval: 400,
      timeoutMsg: 'the row lost the tracker glyph as soon as the message was deselected',
    });
    const icon = await rowGlyph(TRACKER_SUBJECT);
    expect(icon.blocked).toBe('false');
    expect(icon.title).toContain('This email tracks you');

    // Negative control: an ordinary message must NOT inherit the verdict —
    // the summary is keyed per message, and a glyph on every row would be
    // indistinguishable from a glyph that means nothing.
    const others = await browser.execute((needle) => {
      const rows = [...document.querySelectorAll('[data-testid="email-row"]')]
        .filter((r) => r.offsetHeight > 0 && !(r.innerText || '').includes(needle));
      return rows.filter((r) => r.querySelector('[data-testid="tracker-alert-icon"]')).length;
    }, TRACKER_SUBJECT);
    expect(others).toBe(0);
  });

  it('refuses to arm the switch for a free profile', async function () {
    await setPremium(false);
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setTrackerBlockingEnabled(true));
    await clearSelection();
    await openTrackerMessage();

    const html = await frameSource();
    expect(html).toContain('list-manage.com/track/open.php');
    expect(html).not.toContain('data-mv-tracker-blocked');
  });
});
