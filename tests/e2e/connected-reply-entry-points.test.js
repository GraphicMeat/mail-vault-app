/**
 * E2E: the ways into a reply — the sender's address on the open message, the
 * address on a message inside a thread, and the row's 3-dot menu.
 *
 * A message is a line in a list of messages: a click on the line opens or
 * shuts it — in a thread it unfolds that message, in the single viewer it
 * unfolds the details — and the chevron says the same thing explicitly. Only
 * the sender's ADDRESS writes back to him, in the header and in the Sender
 * Details popover. The row menu gained the same reach without the list ever
 * holding a compose prop: Reply (body resolved first, so the quote is the
 * message) and "New message to <sender>".
 *
 * Harness facts these lean on:
 *  - framer-motion exits never finish under the occluded runner window, so
 *    every case asserts the state it moved to, never an animation's end.
 *  - Only plain data crosses into `browser.execute` — the app's CSP has no
 *    `unsafe-eval`, so a rebuilt callback is refused.
 *  - `expect(value, 'message')` throws in this runner: one argument only.
 *  - Each spec file starts on a wiped data dir (wdio.conf.js beforeSession)
 *    and, with several accounts, in All Inboxes: `before` opens account 0's
 *    INBOX, whose fixtures the cases use.
 */

import { waitForApp, waitForEmails, switchToFolder } from './helpers.js';
import { openRowMenu as openMenu, rowMenuItems, clickRowAction } from './rowMenu.js';
import { CROSS_FOLDER_SUBJECT, CROSS_FOLDER_INBOX_BODY } from './mockImap.js';
import {
  closeComposeHard,
  fieldValue,
  modalOpen,
  modalCount,
  testidPresent,
  quotedText,
} from './composeHelpers.js';

// The single message this spec replies to — account 0's INBOX, no thread.
const SUBJECT = 'Luke message 40';
const SENDER = 'sender40@example.com';
const SENDER_NAME = 'Sender 40';
const BODY = 'Body of luke message 40';

// ── what the page can be asked (plain data out, plain data in) ───────────────

/** What the list is showing — for failure messages worth reading. */
const visibleRows = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid="email-row"]')]
    .filter(r => r.offsetHeight > 0)
    .slice(0, 12)
    .map(r => `${r.getAttribute('data-thread-count') || '1'}× ${(r.textContent || '').trim().slice(0, 60)}`));

/** The subject the viewer currently holds — the honest "is it open" answer. */
const selectedSubject = () => browser.execute(() =>
  window.__MAIL_STORE__?.getState?.().selectedEmail?.subject ?? null);

/** The single viewer's sender row and the state its chevron advertises. */
const senderHeader = () => browser.execute(() => {
  const row = document.querySelector('[data-testid="sender-header"]');
  if (!row) return null;
  const btn = row.querySelector('[data-testid="header-toggle"]');
  return {
    visible: row.offsetHeight > 0,
    text: (row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    expanded: btn ? btn.getAttribute('aria-expanded') : null,
    label: btn ? btn.getAttribute('aria-label') : null,
  };
});

/**
 * Every message in the open thread: whether it is still folded (no body, no
 * iframe, no spinner under its header) and what its header line reads —
 * which, folded, is the snippet of its own loaded body.
 */
const threadHeaders = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid="thread-email-header"]')].map(h => ({
    folded: !h.parentElement.querySelector('.email-content, iframe, .animate-spin'),
    text: (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
  })));

/** The rendered body of the thread message at `index`, or null while folded. */
const threadBodyAt = (index) => browser.execute((i) => {
  const h = document.querySelectorAll('[data-testid="thread-email-header"]')[i];
  const body = h?.parentElement.querySelector('.email-content');
  return body ? (body.textContent || '').replace(/\s+/g, ' ').trim() : null;
}, index);

/** Click an element by data-testid — the chevron and the quoted toggle are plain buttons. */
async function clickTestid(testid, scopeIndex = null) {
  const ok = await browser.execute((id, i) => {
    const el = i === null
      ? document.querySelector(`[data-testid="${id}"]`)
      : document.querySelectorAll('[data-testid="thread-email-header"]')[i]?.querySelector(`[data-testid="${id}"]`);
    if (!el || el.offsetHeight === 0) return false;
    el.click();
    return true;
  }, testid, scopeIndex);
  await browser.pause(250);
  return ok;
}

/** The labels the open row menu offers (icon-only wedges carry them in aria-label). */
const menuLabels = async () => (await rowMenuItems()).map(item => item.label);

/**
 * `browser.waitUntil` whose failure names what never happened AND what the
 * page said on the LAST poll. A message built before the wait starts prints
 * an empty page and teaches the next reader nothing.
 */
async function waitFor(probe, ok, what, timeout = 30_000, interval = 500) {
  let last = null;
  try {
    await browser.waitUntil(
      async () => { last = await probe(); return ok(last); },
      { timeout, interval, timeoutMsg: what },
    );
  } catch (err) {
    throw new Error(`${what} — last seen: ${JSON.stringify(last)} (${err.message})`);
  }
  return last;
}

/** Open the plain (non-thread) row carrying `subject` in the reading pane. */
async function openSingleRow(subject) {
  await waitFor(
    async () => {
      const clicked = await browser.execute((subj) => {
        const rows = [...document.querySelectorAll('[data-testid="email-row"]')].filter(r => r.offsetHeight > 0);
        const row = rows.find(r => Number(r.getAttribute('data-thread-count') || 1) === 1
          && (r.textContent || '').includes(subj));
        if (row) { row.click(); return true; }
        // Not in the rendered window — page the virtual list and retry.
        const list = [...document.querySelectorAll('div')]
        // The list is the div with the LARGEST scrollable range, not the
        // first one over a threshold: the sidebar scrolls too once it holds
        // one row more than fits, and it comes first in DOM order.
        .filter(d => d.clientHeight > 200 && d.scrollHeight - d.clientHeight > 200)
        .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0];
        if (list) list.scrollTop = list.scrollTop > 0 ? 0 : list.scrollTop + list.clientHeight;
        return false;
      }, subject);
      return { clicked, open: await selectedSubject(), rows: await visibleRows() };
    },
    (s) => s.open === subject,
    `the viewer never opened "${subject}" from a single (non-thread) row`,
    45_000,
    800,
  );
}

/**
 * Open the multi-message thread carrying `subject`.
 *
 * Threads are built after the list paints (and, for the INBOX view, after the
 * Sent headers arrive), so this polls instead of clicking once. Copied from
 * connected-thread-bodies.test.js, which owns the same fixture.
 */
async function openThread(subject) {
  await waitFor(
    async () => {
      const clicked = await browser.execute((subj) => {
        const rows = [...document.querySelectorAll('[data-testid="email-row"]')];
        const row = rows.find(r => r.offsetHeight > 0
          && Number(r.getAttribute('data-thread-count') || 1) > 1
          && (r.textContent || '').includes(subj));
        if (row) { row.click(); return true; }
        const list = [...document.querySelectorAll('div')]
        // The list is the div with the LARGEST scrollable range, not the
        // first one over a threshold: the sidebar scrolls too once it holds
        // one row more than fits, and it comes first in DOM order.
        .filter(d => d.clientHeight > 200 && d.scrollHeight - d.clientHeight > 200)
        .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0];
        if (list) list.scrollTop = list.scrollTop > 0 ? 0 : list.scrollTop + list.clientHeight;
        return false;
      }, subject);
      const isThread = clicked
        && await browser.execute((subj) =>
          (document.querySelector('.reader-thread-heading h1')?.textContent || '').includes(subj), subject);
      return { clicked, isThread, rows: await visibleRows() };
    },
    (s) => s.isThread,
    `no thread row for "${subject}" opened the thread view`,
    45_000,
    1000,
  );
}

/** Open the actions menu of the first rendered row carrying `subject`. */
async function openRowMenu(subject) {
  const row = await openMenu({ text: subject },
    `the row menu never opened on the row carrying "${subject}" — rows: ${JSON.stringify(await visibleRows())}`, 20_000);
  return row;
}

/**
 * Record what the app hands the daemon to send, and keep that one command
 * from leaving: a reply sent here would land in the shared mock server's Sent
 * folder and thread into the rows the cases below open. Every other command
 * reaches the real bridge. Installed the way connected-attachments.test.js
 * installs its probe (`core.invoke` is non-writable on this runtime).
 */
const installSendProbe = () => browser.execute(() => {
  const tauri = window.__TAURI__;
  const core = tauri.core;
  if (core.invoke?.__mvSendProbe) return true;
  const real = core.invoke;
  window.__MV_SENDS__ = [];
  const probe = (cmd, args) => {
    // Daemon-owned: transport hands it over as `daemon_rpc`. Compose stages
    // its copy for real (`compose.stage`) and sends with `compose.send`.
    if (cmd === 'daemon_rpc' && args?.method === 'compose.send') {
      window.__MV_SENDS__.push(args.params);
      return Promise.resolve({ success: true, simulated: true });
    }
    return real(cmd, args);
  };
  probe.__mvSendProbe = true;
  try { core.invoke = probe; } catch { /* non-writable */ }
  if (core.invoke !== probe) {
    try {
      Object.defineProperty(core, 'invoke', { value: probe, writable: true, configurable: true });
    } catch { /* non-configurable */ }
  }
  if (core.invoke !== probe) window.__TAURI__ = { ...tauri, core: { ...core, invoke: probe } };
  window.__MV_SEND_PROBE_RESTORE__ = () => {
    try { core.invoke = real; } catch { /* see above */ }
    if (core.invoke !== real) {
      try {
        Object.defineProperty(core, 'invoke', { value: real, writable: true, configurable: true });
      } catch { /* non-configurable */ }
    }
    window.__TAURI__ = tauri;
    delete window.__MV_SEND_PROBE_RESTORE__;
  };
  return window.__TAURI__.core.invoke?.__mvSendProbe === true;
});

const removeSendProbe = () => browser.execute(() => {
  if (typeof window.__MV_SEND_PROBE_RESTORE__ === 'function') window.__MV_SEND_PROBE_RESTORE__();
  return true;
});

/** The text and HTML of the first message handed to compose.send, or null. */
const sentBody = () => browser.execute(() => {
  const email = (window.__MV_SENDS__ || [])[0]?.email;
  return email ? `${email.text || ''}\n${email.html || ''}` : null;
});

/** Press Send on the compose window on screen. */
const clickSend = () => browser.execute(() => {
  const btn = document.querySelector('[data-testid="compose-send"]');
  if (!btn) return false;
  btn.click();
  return true;
});

/** The index of the folded thread message whose snippet already reads `snippet`. */
const foldedWith = (headers, snippet) =>
  headers.findIndex(h => h.folded && h.text.includes(snippet));

/**
 * The compose window once it is not merely mounted but PREFILLED.
 *
 * ComposeModal fills its fields from an effect, so the modal is on screen with
 * every field empty for a frame. A wait that stops at "a modal exists" catches
 * that frame whenever compose is opened off a promise (a resolved body, the
 * row menu's resolver) and reports an empty To as the product's answer.
 */
const prefilledCompose = (what) => waitFor(
  async () => ({
    open: await modalOpen(),
    count: await modalCount(),
    to: await fieldValue('compose-to'),
    subject: await fieldValue('compose-subject'),
  }),
  (s) => s.open && !!s.to,
  what,
  25_000,
  300,
);

describe('Reply entry points — header, thread message, row menu', function () {
  this.timeout(120_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await switchToFolder('luke@mock.test', 'INBOX');
  });

  afterEach(async function () {
    await closeComposeHard();
  });

  // ── the single viewer ──────────────────────────────────────────────

  it('the open message\'s header unfolds the details and composes nothing', async function () {
    await openSingleRow(SUBJECT);

    const shut = await waitFor(
      senderHeader,
      (h) => !!h && h.visible,
      'the viewer showed no [data-testid="sender-header"] after the row was opened',
      15_000,
      300,
    );
    expect(shut.expanded).toBe('false');

    expect(await clickTestid('sender-header')).toBe(true);
    const open = await waitFor(
      senderHeader,
      (h) => !!h && h.expanded === 'true',
      'a click on the sender header did not unfold the details',
      10_000,
      200,
    );
    expect(open.text).toContain('To:');
    // Nothing was composed: the address is the only thing that does that.
    await browser.pause(600);
    expect(await modalCount()).toBe(0);

    // Put it back, so the chevron case starts where it used to.
    expect(await clickTestid('sender-header')).toBe(true);
    await waitFor(
      senderHeader,
      (h) => !!h && h.expanded === 'false',
      'a second click on the sender header did not fold the details again',
      10_000,
      200,
    );
  });

  it('the sender address on the open message replies to it', async function () {
    expect(await selectedSubject()).toBe(SUBJECT);

    expect(await clickTestid('sender-address')).toBe(true);
    const compose = await prefilledCompose(
      'clicking the sender address opened no compose window addressed to the sender',
    );

    expect(compose.to).toBe(SENDER);
    expect(compose.subject).toBe(`Re: ${SUBJECT}`);
    // Composing is not folding: the details are where they were.
    expect((await senderHeader()).expanded).toBe('false');
  });

  it('two quick clicks on the address open one compose', async function () {
    // A double-click — or a drag over the address that ends in a click —
    // calls the reply handler twice. Both clicks go in ONE execute: back to
    // back, with no runner pause in between, which is what a real
    // double-click looks like to the page.
    await openSingleRow(SUBJECT);
    await waitFor(
      senderHeader,
      (h) => !!h && h.visible,
      'the viewer showed no [data-testid="sender-header"] before the double click',
      15_000,
      300,
    );

    const clicked = await browser.execute(() => {
      const el = document.querySelector('[data-testid="sender-address"]');
      if (!el || el.offsetHeight === 0) return false;
      el.click();
      el.click();
      return true;
    });
    expect(clicked).toBe(true);

    await prefilledCompose(
      'two clicks on the sender address opened no compose window addressed to the sender',
    );
    // A second window would mount in a later frame: settle before counting, or
    // a green here only means the poll was early.
    await browser.pause(1000);
    expect(await modalCount()).toBe(1);
    expect(await fieldValue('compose-subject')).toBe(`Re: ${SUBJECT}`);
  });

  it('the chevron unfolds the details and opens nothing', async function () {
    // The same message, still open — the compose above was closed in afterEach.
    expect(await selectedSubject()).toBe(SUBJECT);
    expect(await modalCount()).toBe(0);

    expect(await clickTestid('header-toggle')).toBe(true);
    const open = await waitFor(
      senderHeader,
      (h) => !!h && h.expanded === 'true',
      'the chevron did not report aria-expanded="true" after it was clicked',
      10_000,
      200,
    );
    // Unfolded means the details are actually there, not just an attribute.
    expect(open.text).toContain('To:');
    expect(open.label).toBe('Hide details');
    expect(await modalCount()).toBe(0);

    expect(await clickTestid('header-toggle')).toBe(true);
    const shut = await waitFor(
      senderHeader,
      (h) => !!h && h.expanded === 'false',
      'the chevron did not fold the details again on a second click',
      10_000,
      200,
    );
    expect(shut.label).toBe('Show details');
    expect(await modalCount()).toBe(0);
  });

  // ── a message inside a thread ──────────────────────────────────────

  describe('inside a thread', function () {
    /** The folded partner message — found once, used by both cases. */
    let folded = -1;

    it('a click on a folded thread message unfolds it instead of composing', async function () {
      await openThread(CROSS_FOLDER_SUBJECT);

      // Folded, and its snippet is its OWN body — that is the body having
      // loaded, which is what makes the later "the reply quotes it" provable.
      const headers = await waitFor(
        threadHeaders,
        (hs) => foldedWith(hs, CROSS_FOLDER_INBOX_BODY) >= 0,
        `no folded thread message showed the snippet "${CROSS_FOLDER_INBOX_BODY}"`,
        30_000,
        1000,
      );
      folded = foldedWith(headers, CROSS_FOLDER_INBOX_BODY);

      // The snippet line, not the sender row: the line the reader's eye is on
      // when the message is shut.
      const clicked = await browser.execute((i) => {
        const h = document.querySelectorAll('[data-testid="thread-email-header"]')[i];
        const line = h?.querySelector('p');
        if (!line || line.offsetHeight === 0) return false;
        line.click();
        return true;
      }, folded);
      expect(clicked).toBe(true);

      const body = await waitFor(
        () => threadBodyAt(folded),
        (text) => !!text && text.includes(CROSS_FOLDER_INBOX_BODY),
        'a click on the folded thread message did not render its body',
        20_000,
        400,
      );
      expect(body).toContain(CROSS_FOLDER_INBOX_BODY);
      expect(await modalCount()).toBe(0);

      // Shut it again — the same target folds both ways, and the address case
      // below starts from the message folded.
      expect(await clickTestid('header-toggle', folded)).toBe(true);
      await waitFor(
        () => threadBodyAt(folded),
        (text) => text === null,
        'the thread message never folded again',
        15_000,
        400,
      );
      expect(await modalCount()).toBe(0);
    });

    it('the address on a thread message replies to THAT message', async function () {
      expect(folded).toBeGreaterThanOrEqual(0);
      expect(await modalCount()).toBe(0);

      expect(await clickTestid('sender-address', folded)).toBe(true);

      const compose = await prefilledCompose(
        'clicking the address on the folded thread message opened no compose window',
      );

      // The message clicked, not the newest one in the thread (our Sent reply,
      // which would answer ourselves).
      expect(compose.to).toBe('partner@example.com');
      expect(compose.subject).toBe(`Re: ${CROSS_FOLDER_SUBJECT}`);

      // A reply opens with the original beside it.
      await waitFor(
        () => testidPresent('compose-quoted'),
        (present) => present,
        'the reply never showed its quoted original, so what it quotes is unproven',
        10_000,
        200,
      );
      const quoted = await waitFor(
        quotedText,
        (text) => !!text && text.includes(CROSS_FOLDER_INBOX_BODY),
        'the quote never showed the body of the message it answers',
        10_000,
        200,
      );
      expect(quoted).toContain(CROSS_FOLDER_INBOX_BODY);
    });

    it('the thread chevron unfolds the message without a compose', async function () {
      expect(folded).toBeGreaterThanOrEqual(0);
      expect(await modalCount()).toBe(0);

      expect(await clickTestid('header-toggle', folded)).toBe(true);
      const body = await waitFor(
        () => threadBodyAt(folded),
        (text) => !!text && text.includes(CROSS_FOLDER_INBOX_BODY),
        'the thread chevron did not render that message\'s body',
        20_000,
        400,
      );
      expect(body).toContain(CROSS_FOLDER_INBOX_BODY);
      expect(await modalCount()).toBe(0);
    });
  });

  // ── the row's 3-dot menu ───────────────────────────────────────────

  it('the row menu starts a new conversation with the sender', async function () {
    await openRowMenu(SUBJECT);
    expect(await menuLabels()).toContain(`New message to ${SENDER_NAME}`);
    expect(await clickRowAction('newMessage')).toBe(true);

    const compose = await prefilledCompose(
      'the row menu\'s "New message to" opened no compose window addressed to the sender',
    );

    expect(compose.to).toBe(SENDER);
    // A fresh conversation: no subject, and no original to read beside it.
    expect(compose.subject).toBe('');
    expect(await testidPresent('compose-context-toggle')).toBe(false);
  });

  // Last on purpose: the send below still runs the rest of composeSend (the
  // staged Sent copy, \Answered), which can thread "Re: ..." into the row the
  // other cases find by this subject.
  it('the row menu replies with the body loaded', async function () {
    await openRowMenu(SUBJECT);
    expect(await menuLabels()).toContain('Reply');
    expect(await clickRowAction('reply')).toBe(true);

    const compose = await prefilledCompose(
      'the row menu\'s Reply opened no compose window addressed to the sender',
    );

    expect(compose.subject).toBe(`Re: ${SUBJECT}`);
    expect(compose.to).toBe(SENDER);

    // The menu only ever holds the row's header. The compose pane loads a
    // body of its own to show, so the quote on screen proves nothing about
    // what compose opened with; the message sent does: its quote is built
    // from the reply target, so it holds the body only if the body was
    // resolved before compose opened.
    expect(await installSendProbe()).toBe(true);
    try {
      expect(await clickSend()).toBe(true);
      const sent = await waitFor(
        sentBody,
        (body) => body !== null,
        'the reply opened from the row menu was never handed to compose.send',
        30_000,
        300,
      );
      expect(sent).toContain(BODY);
    } finally {
      await removeSendProbe();
    }
  });
});
