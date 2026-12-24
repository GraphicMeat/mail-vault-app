/**
 * E2E: a refresh of All Inboxes leaves a list that was scrolled down where it is. Each one used to
 * put the list back at its first 50 rows and fill it again: the list became shorter than the place
 * scrolled to, so the browser moved it up.
 */

import { waitForApp, waitForEmails } from './helpers.js';

describe('All Inboxes refreshed while scrolled down', function () {
  this.timeout(180_000);

  // The scrolling box around the rows, not the sidebar's.
  const place = () => browser.execute(() => {
    let box = document.querySelector('.mail-list [data-testid="email-row"]');
    while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    return box && { top: Math.round(box.scrollTop), height: box.scrollHeight };
  });

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await browser.execute(() => document.querySelector('[data-testid="all-inboxes-btn"]').click());
    await browser.waitUntil(() => browser.execute(() => {
      const s = window.__MAIL_STORE__.getState();
      return s.activeMailbox === 'UNIFIED' && !s.loading && !s.loadingProgress && s.emails.length > 200;
    }), { timeout: 60_000, interval: 300, timeoutMsg: 'All Inboxes never held more than 200 emails' });
  });

  it('keeps its rows and its place', async function () {
    await browser.execute(() => {
      let box = document.querySelector('.mail-list [data-testid="email-row"]');
      while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      box.scrollTop = Math.round(box.scrollHeight * 0.7);
      window.__REFRESH_LENGTHS__ = [];
      window.__REFRESH_STOP__ = window.__MAIL_STORE__.subscribe((s, prev) => {
        if (s.emails !== prev.emails) window.__REFRESH_LENGTHS__.push(s.emails.length);
      });
    });
    await browser.pause(500);
    const before = await place();
    const had = await browser.execute(() => window.__MAIL_STORE__.getState().emails.length);
    expect(before.top).toBeGreaterThan(50 * 60);

    await browser.execute(() => { void window.__MAIL_STORE__.getState().loadUnifiedInbox(null, 'INBOX'); });
    await browser.waitUntil(() => browser.execute(() => window.__REFRESH_LENGTHS__.length > 0 && !window.__MAIL_STORE__.getState().loadingProgress),
      { timeout: 30_000, interval: 100, timeoutMsg: 'the refresh never put the list on screen' });
    await browser.pause(500);

    const lengths = await browser.execute(() => { window.__REFRESH_STOP__(); return window.__REFRESH_LENGTHS__; });
    expect(Math.min(...lengths)).toBeGreaterThanOrEqual(had);
    expect((await place()).top).toBe(before.top);
  });
});
