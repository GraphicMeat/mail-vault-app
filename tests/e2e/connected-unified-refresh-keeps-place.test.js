/**
 * E2E: a refresh of All Inboxes leaves a list that was scrolled down where it is. Each one used to
 * put the list back at its first 50 rows and fill it again: the list became shorter than the place
 * scrolled to, so the browser moved it up.
 */

import { ImapFlow } from 'imapflow';
import { MOCK_PASSWORD } from './mockImap.js';
import { waitForApp, waitForEmails } from './helpers.js';
import { setListView } from './listTools.js';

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

  // The place it keeps is the rows', not the scroll offset's: new mail on top used to push the rows
  // down under whoever read them.
  describe('when new mail arrives above', () => {
    const YODA = 'yoda@mock.test';
    const SUBJECT = 'Arrived above the rows being read';

    async function withInbox(fn) {
      const { host, port } = browser.mockImap[2]; // MOCK_ACCOUNTS order: luke, vader, yoda
      const client = new ImapFlow({ host, port, secure: false, auth: { user: YODA, pass: MOCK_PASSWORD }, logger: false });
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try { return await fn(client); } finally { lock.release(); await client.logout(); }
    }

    after(async () => {
      await withInbox(async (client) => {
        const uids = await client.search({ subject: SUBJECT }, { uid: true });
        if (uids?.length) await client.messageDelete(uids, { uid: true });
      });
    });

    /** Delivers `subject`, newer than `newest`, and waits until the list has it on top. */
    async function arrive(subject, newest) {
      const date = new Date(newest + 60_000);
      await withInbox(client => client.append('INBOX', Buffer.from([
        'From: Postman <postman@mock.test>', `To: ${YODA}`, `Subject: ${subject}`,
        `Date: ${date.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <above-${Date.now()}@mock.test>`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'Hello', '',
      ].join('\r\n')), [], date));
      await browser.waitUntil(() => browser.execute((name) => {
        const { sortedEmails } = window.__MAIL_STORE__.getState();
        const at = sortedEmails.findIndex(e => e.subject === name);
        return at >= 0 && at < 5;
      }, subject), { timeout: 60_000, interval: 200, timeoutMsg: 'the new mail never came to the top of the list' });
      await browser.pause(800);
    }

    /** The first row wholly in sight, by its message, and its offset from the top of the box. */
    const firstRow = () => browser.execute(() => {
      let box = document.querySelector('.mail-list [data-testid="email-row"]');
      while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      const edge = box.getBoundingClientRect().top;
      const row = [...box.querySelectorAll('[data-testid="email-row"]')]
        .map(el => ({ el, at: el.getBoundingClientRect().top - edge }))
        .filter(r => r.at >= 0).sort((a, b) => a.at - b.at)[0];
      return { id: row.el.textContent, at: row.at, top: box.scrollTop };
    });

    it('keeps the first row in sight where it is on screen', async function () {
      const newest = await browser.execute(() => {
        let box = document.querySelector('.mail-list [data-testid="email-row"]');
        while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
        box.scrollTop = Math.round(box.scrollHeight * 0.5) + 17;
        return Math.max(...window.__MAIL_STORE__.getState().emails.map(e => new Date(e.date).getTime()).filter(Number.isFinite));
      });
      await browser.pause(800);
      const before = await firstRow();
      expect(before.top).toBeGreaterThan(1000);

      await arrive(SUBJECT, newest);

      const now = await firstRow();
      // The list did grow above the rows: without this the case proves nothing.
      expect(now.top).toBeGreaterThan(before.top + 20);
      expect(now.id).toBe(before.id);
      expect(Math.abs(now.at - before.at)).toBeLessThanOrEqual(2);
    });

    // Up to 60 rows the Explorer draws them all, in the page's own flow, so the place it keeps is
    // right only when each is as high as the arithmetic says.
    it('keeps it in the Explorer too, in a list short enough to be drawn whole', async function () {
      try {
        await setListView('Explorer');
        await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="explorer-search"]')),
          { timeout: 15_000, timeoutMsg: 'the Explorer never opened' });
        const rows = () => browser.execute(() => document.querySelectorAll('[data-testid="explorer-scroll"] [data-testid="email-row"]').length);
        const words = await browser.execute(() => {
          const count = new Map();
          for (const e of window.__MAIL_STORE__.getState().sortedEmails) {
            for (const word of new Set((e.subject || '').toLowerCase().match(/[a-z0-9]{2,}/g))) count.set(word, (count.get(word) || 0) + 1);
          }
          return [...count].filter(([, n]) => n >= 25 && n <= 55).map(([word]) => word);
        });
        let word;
        for (word of words) {
          await browser.execute((text) => {
            const input = document.querySelector('[data-testid="explorer-search"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }, word);
          await browser.pause(400);
          if (await rows() >= 25 && await rows() < 60) break;
        }
        const had = await rows();
        console.log(`[explorer] "${word}" of ${words.length} words lists ${had} rows`);
        expect(had).toBeGreaterThanOrEqual(25);
        expect(had).toBeLessThan(60);

        const newest = await browser.execute(() => {
          const box = document.querySelector('[data-testid="explorer-scroll"]');
          box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) * 0.5) + 17;
          return Math.max(...window.__MAIL_STORE__.getState().emails.map(e => new Date(e.date).getTime()).filter(Number.isFinite));
        });
        await browser.pause(800);
        const at = () => browser.execute(() => {
          const box = document.querySelector('[data-testid="explorer-scroll"]');
          const edge = box.getBoundingClientRect().top;
          const row = [...box.querySelectorAll('[data-testid="email-row"]')]
            .map(el => ({ el, at: el.getBoundingClientRect().top - edge }))
            .filter(r => r.at >= 0).sort((a, b) => a.at - b.at)[0];
          return { id: row.el.textContent, at: row.at, top: box.scrollTop };
        });
        const before = await at();
        expect(before.top).toBeGreaterThan(100);
        await arrive(`${SUBJECT} ${word}`, newest);
        const now = await at();
        expect(await rows()).toBe(had + 1);
        expect(now.top).toBeGreaterThan(before.top + 20);
        expect(now.id).toBe(before.id);
        expect(Math.abs(now.at - before.at)).toBeLessThanOrEqual(2);
      } finally {
        await setListView('List');
      }
    });
  });
});
