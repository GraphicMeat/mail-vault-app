/**
 * What the app is allowed to say about where a message lives.
 *
 * Two claims, one message, and they used to disagree on screen: a gold "your
 * only copy · deleted from the server" row under a green "saved in your vault ·
 * also still on the server" band. Both halves were wrong, in opposite
 * directions.
 *
 *  1. The ROW over-claimed. `local-only` was derived from the ACTIVE MAILBOX's
 *     uid set — "not in INBOX" printed as "not on the server". A message
 *     archived out of INBOX by Gmail, moved to a label, or sitting in the Bin
 *     is absent from that set and entirely alive. This file reproduces exactly
 *     that with a MOVE by another mail client: the message leaves INBOX for the
 *     Bin, stays on the server, and the vault row must stay quiet. A Move in
 *     this app takes the vault copy along; its row must stay quiet too while
 *     the server is slow to answer.
 *
 *  2. The BAND could not reach the alarm at all. It read `source` off the
 *     viewer's own copy of the message (in-memory cache / vault `.eml` / server
 *     fetch), and every vault read stamps `source: 'local'`, so `local-only`
 *     was unreachable there by construction. It now reads the row the list
 *     derived — so the two claims are one claim.
 *
 * Both are asserted on two accounts, because the derivation is per-account and
 * the first version of this bug only showed up on a switch.
 *
 * Deliberately paired with connected-state-icons (amber is never rendered
 * without proof) and connected-bulk-delete-everywhere (amber IS rendered when
 * this app deletes the server copy). Neither of those watches the viewer.
 */

import { ImapFlow } from 'imapflow';
import { waitForApp, reloadApp, waitForEmails, switchToFolder } from './helpers.js';
import { MOCK_PASSWORD } from './mockImap.js';
import { CONFIRM_DIALOG, clickSelectionAction, confirmSelectionDialog } from './selectionBar.js';
import { clearSelection, listRows, showRow, toggleRows } from './listRows.js';
import { wakeRows } from './rowMenu.js';

// Not 1 to 5: Luke's Sent folder holds other mail under the same Message-IDs.
const LUKE_MAIL = /^Luke message (?![1-5]$)\d+$/;

describe('Custody claims', function () {
  this.timeout(240000);

  const LUKE = 'luke@mock.test';
  // Account 3. Nothing else reads its folders, and its server takes 4 s for a
  // MOVE (wdio.conf.js).
  const YODA = 'yoda@mock.test';

  const rowFor = async (subject) => (await listRows()).find((r) => r.subject === subject);

  /** Whether the open mailbox still holds the message, drawn or not. */
  const listHolds = (subject) => browser.execute((wanted) =>
    window.__MAIL_STORE__.getState().sortedEmails.some((e) => e.subject === wanted), subject);

  /**
   * Scroll to the end of the list. It draws only the rows near its viewport and
   * a folder opens at the top, while every message this file uses is among the
   * oldest: yoda's three newest uids are the fault fixtures.
   */
  const showOldestRows = () => browser.waitUntil(() => browser.execute(() => {
    const last = [...document.querySelectorAll('.mail-list [data-testid="email-row"]')].at(-1);
    let box = last?.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    if (!box) return !!last; // every row fits
    const end = box.scrollHeight - box.clientHeight;
    const settled = end - box.scrollTop < 2;
    box.scrollTop = end;
    return settled && last.getBoundingClientRect().top < box.getBoundingClientRect().bottom
      && last.getBoundingClientRect().bottom > box.getBoundingClientRect().top;
  }), { timeout: 15_000, interval: 300, timeoutMsg: 'the list never drew its oldest rows' });

  async function openOldest(account) {
    await switchToFolder(account, 'INBOX');
    await showOldestRows();
  }

  const bandText = () => browser.execute(() =>
    document.querySelector('[data-testid="email-custody-band"]')?.innerText || null);

  /**
   * How many custody glyphs the OPEN MESSAGE carries — the answer must be zero.
   *
   * The band is the viewer's one custody statement, and it reads the row's
   * derivation (custodyRowFor). The sender line used to carry a second glyph a
   * few centimetres below it, derived instead from `archivedEmailIds` — a uid
   * set — so a message the band called "Saved in your vault" wore a blue cloud
   * saying "On the server · Not saved to your vault yet".
   *
   * Scoped through the band's own parent rather than the whole document: the
   * list's rows carry glyphs by design, including thread children that are not
   * inside an `email-row`. `null` means no message is open, which is a
   * different answer from zero.
   */
  const viewerIconCount = () => browser.execute(() => {
    const band = document.querySelector('[data-testid="email-custody-band"]');
    if (!band || !band.parentElement) return null;
    return band.parentElement.querySelectorAll('[data-testid="msg-state-icon"]').length;
  });

  /** Glyphs anywhere on screen — the control that keeps the check above honest. */
  const totalIconCount = () => browser.execute(() =>
    document.querySelectorAll('[data-testid="msg-state-icon"]').length);

  /**
   * Ask the server whether ANY folder still holds this vault row's Message-ID —
   * the every-folder sweep (`probeServerCopy`) the viewer's "Check the server"
   * button used to run. The button is gone (c719364e), and opening a readable
   * vault copy never reaches the server fetch whose "gone" answer starts the
   * sweep on its own, so the spec calls the workflow through its e2e seam and
   * reads the verdict it returns — a 'present' answer has no UI of its own now.
   *
   * The uid comes from `localEmails` by subject AND account: uids collide
   * across accounts, and the vault row is the one the verdict is stamped on.
   */
  async function probeServer(account, subject) {
    const r = await browser.executeAsync((email, needle, done) => {
      const s = window.__MAIL_STORE__?.getState?.();
      const acct = s?.accounts?.find((a) => a.email === email);
      const row = (s?.localEmails || []).find((e) => e.subject === needle
        && (e._accountId == null || e._accountId === acct?.id));
      if (typeof window.__CUSTODY_PROBE__ !== 'function') return done({ ok: false, reason: 'no __CUSTODY_PROBE__ seam in this build' });
      if (!acct || !row) return done({ ok: false, reason: `no vault row "${needle}" for ${email}` });
      window.__CUSTODY_PROBE__(row.uid, { accountId: acct.id, mailbox: 'INBOX' })
        .then((result) => done({ ok: true, result }), (e) => done({ ok: false, reason: String((e && e.message) || e) }));
    }, account, subject);
    if (!r.ok) throw new Error(`server sweep for "${subject}" did not run: ${r.reason}`);
    return r.result;
  }

  /**
   * Delete a message from the mock server with our own IMAP connection —
   * behind the app's back, which is the whole point. Every other way of losing
   * a server copy in this suite goes through the app, and the app stamps
   * `serverDeleted` when it does; this is the case nobody told the app about,
   * and the only evidence available afterwards is a sweep of the folders.
   */
  async function expungeBehindTheApp(serverIndex, user, mailbox, subject) {
    const { host, port } = browser.mockImap[serverIndex];
    const client = new ImapFlow({
      host, port, secure: false, auth: { user, pass: MOCK_PASSWORD }, logger: false,
    });
    await client.connect();
    const lock = await client.getMailboxLock(mailbox);
    try {
      const uids = await client.search({ subject }, { uid: true });
      expect(uids.length).toBeGreaterThan(0);
      await client.messageDelete(uids, { uid: true });
      // Prove it actually went, or the assertion below would pass on a delete
      // that never happened AND on a probe that never looked.
      expect(await client.search({ subject }, { uid: true })).toEqual([]);
    } finally {
      lock.release();
      await client.logout();
    }
  }

  /** Pick this row alone, whatever an earlier bar action left picked. */
  async function pickRow(subject) {
    await clearSelection();
    expect(await toggleRows(subject)).toBe(1);
  }

  /** The bar's confirmation, held to the label its confirm button must carry. */
  async function confirmWith(label) {
    await browser.waitUntil(() => browser.execute((sel, wanted) =>
      [...document.querySelectorAll(`${sel} button`)].at(-1)?.textContent.trim() === wanted, CONFIRM_DIALOG, label), {
      timeout: 15_000, interval: 200, timeoutMsg: `no confirmation offered "${label}"`,
    });
    expect(await confirmSelectionDialog()).toBe(true);
  }

  /** Open the row and wait until the reader shows this message: a click right after a folder opens can be lost. */
  async function openRow(subject) {
    await clearSelection(); // while selection is on, a click picks the row instead
    const open = () => browser.execute((wanted) => {
      const row = [...document.querySelectorAll('.mail-list [data-testid="email-row"]')]
        .find((el) => (el.querySelector('[data-testid="row-subject"]')?.textContent || '').trim() === wanted);
      // A click right after the folder opened can mark the row and still leave the reader empty.
      if (row && (!row.dataset.current || document.querySelector('.reader-welcome'))) row.click();
      return !!row?.dataset.current
        && (document.querySelector('.email-reader h1')?.textContent || '').includes(wanted);
    }, subject);
    try { return await browser.waitUntil(open, { timeout: 30_000, interval: 500 }); }
    catch {
      const at = await browser.execute(() => {
        const s = window.__MAIL_STORE__.getState();
        return { selectedEmailId: s.selectedEmailId, picked: [...s.selectedEmailIds], loading: s.loadingEmail, error: s.error,
          mailbox: s.activeMailbox, editing: !!document.querySelector('.desk-edit-bar'),
          rows: [...document.querySelectorAll('.mail-list [data-testid="email-row"]')].map((r) => `${r.innerText.replace(/\s+/g, ' ')} ${r.dataset.current || ''}`),
          reader: document.querySelector('.email-reader, .reader-thread-heading, .reader-welcome')?.innerText.slice(0, 200) };
      });
      throw new Error(`"${subject}" never opened in the reader: ${JSON.stringify(at, null, 1)}`);
    }
  }

  /**
   * Archive ONE row through its own hover button — a different workflow from
   * `archive()` below, and the distinction matters.
   *
   * The selection bar routes to `saveEmailsLocally`, which rebuilds
   * `localEmails` from `readLocalEmailIndex` and therefore carries custody by
   * construction. The row's own button routes to `saveEmailLocally`, which
   * rebuilds from the vault files. Only the second could drop the stamp, so
   * only the second proves anything about it.
   *
   * A row draws its actions only while selection is off.
   */
  async function archiveRowButton(subject) {
    await clearSelection();
    await wakeRows();
    const clicked = await browser.execute((needle) => {
      for (const row of document.querySelectorAll('[data-testid="email-row"]')) {
        if ((row.querySelector('[data-testid="row-subject"]')?.textContent || '').trim() !== needle) continue;
        const btn = row.querySelector('[data-quick-action="archive"]');
        if (!btn) return false;
        btn.click();
        return true;
      }
      return false;
    }, subject);
    expect(clicked).toBe(true);
    await browser.waitUntil(async () => !!(await rowFor(subject))?.state?.startsWith('archived'), {
      timeout: 60_000, interval: 300,
      timeoutMsg: `"${subject}" never became an archived row after the row's own Archive button`,
    });
  }

  /** Archive the named row through the selection bar, and wait for the vault glyph. */
  async function archive(subject) {
    await pickRow(subject);
    expect(await clickSelectionAction('archive')).toBe(true);
    await browser.waitUntil(async () => !!(await rowFor(subject))?.state?.startsWith('archived'), {
      timeout: 60_000, interval: 300,
      timeoutMsg: `"${subject}" never became an archived row`,
    });
  }

  /** Our own IMAP connection to an account's server, as another mail client has. */
  async function asAnotherClient(user, run) {
    const { host, port } = browser.mockImap[(browser.mockAccounts || []).findIndex((a) => a.email === user)];
    const client = new ImapFlow({
      host, port, secure: false, auth: { user, pass: MOCK_PASSWORD }, logger: false,
    });
    await client.connect();
    try { return await run(client); } finally { await client.logout(); }
  }

  /** Another mail client moves the message to the Bin — still on the server, just not in INBOX. */
  const moveToBinBehindTheApp = (user, subject) => asAnotherClient(user, async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    // SUBJECT searches for a part: "Luke message 7" is in "Luke message 70" too.
    const uidsOf = async () => {
      const uids = [];
      for await (const m of client.fetch('1:*', { uid: true, envelope: true })) if (m.envelope?.subject === subject) uids.push(m.uid);
      return uids;
    };
    try {
      const uids = await uidsOf();
      expect(uids.length).toBe(1);
      expect(await client.messageMove(uids, 'Trash', { uid: true })).toBeTruthy();
      expect(await uidsOf()).toEqual([]);
    } finally { lock.release(); }
  });

  /**
   * A message of this file's own, older than every fixture, so the end of the
   * list draws it. One mock server serves the whole run: a fixture this file
   * takes is one a later spec misses, and yoda's few are all somebody's
   * (connected-delete-undo and connected-storage-matrix need 903).
   */
  const OWN_SUBJECT = 'Custody claims move this';
  const deliverOwn = (user) => asAnotherClient(user, (client) => {
    const date = new Date(Date.UTC(2025, 11, 1));
    return client.append('INBOX', Buffer.from([
      'From: Mover <mover@mock.test>', `To: ${user}`, `Subject: ${OWN_SUBJECT}`,
      `Date: ${date.toUTCString()}`, `Message-ID: <custody-claims-move-${user}>`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'Moved by this app.', '',
    ].join('\r\n')), [], date);
  });
  const removeOwn = (user) => asAnotherClient(user, async (client) => {
    for (const mailbox of ['INBOX', 'Trash']) {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const uids = await client.search({ subject: OWN_SUBJECT }, { uid: true });
        if (uids.length) await client.messageDelete(uids, { uid: true });
      } finally { lock.release(); }
    }
  });

  before(async function () {
    await waitForApp();
    await waitForEmails();
  });

  after(async function () {
    for (const user of [LUKE, YODA]) {
      try { await removeOwn(user); } catch (e) { console.warn(`[custody-claims] could not remove the own message of ${user}:`, e.message); }
    }
    try { await switchToFolder(LUKE, 'INBOX'); } catch { /* best effort */ }
  });

  /**
   * Every distinct icon this row shows while `action` runs, including states
   * that live for a single frame.
   *
   * Sampling, not a settled read: the false-gold state arrives LATE. The row
   * renders `archived` from the vault the moment the server row goes, and only
   * turns gold when the next full UID SEARCH comes back and the derivation sees
   * a uid the mailbox no longer lists. A single assertion after "it settled"
   * reads the honest frame and misses the lie that follows it — the first
   * version of this file passed against the unfixed app for exactly that reason.
   */
  async function iconsSeenFor(subject, ms) {
    const seen = new Set();
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try {
        const r = await rowFor(subject);
        if (r?.state) seen.add(r.state);
      } catch { /* a sample taken mid-navigation loses the context; skip it */ }
    }
    return [...seen];
  }

  for (const [account, subjectRe] of [[LUKE, LUKE_MAIL], [YODA, /^Yoda message \d+$/]]) {
    describe(`${account}`, function () {
      it('keeps a vault row quiet — row and viewer — when the message only left the mailbox', async function () {
        await openOldest(account);

        // The OLDEST row, not the newest: yoda's three newest uids are
        // the fault fixtures (907 refuses its body, 908 is unreachable, 909
        // answers "no such uid"), and this test is about a healthy message.
        const candidates = (await listRows()).filter((r) => subjectRe.test(r.subject));
        expect(candidates.length).toBeGreaterThan(0);
        const subject = candidates[candidates.length - 1].subject;

        await archive(subject);
        await moveToBinBehindTheApp(account, subject);

        // Prove the premise before asserting on it: the message really is out
        // of INBOX and really is still on the server, in the Bin. Without this
        // a move that silently failed would leave the row on the server list,
        // where it is green for the wrong reason.
        await switchToFolder(account, 'Trash');
        await browser.waitUntil(async () => !!(await rowFor(subject)), {
          timeout: 60_000, interval: 300,
          timeoutMsg: `"${subject}" never arrived in the Bin — the move did not land`,
        });

        // Reload before reading the claim. A move leaves the moved uid in the
        // session's merged uid set (loadEmails unions, it does not subtract),
        // so the in-session derivation can stay green by accident; the cold
        // path enumerates the mailbox afresh and marks the set complete. That
        // is the state a user actually sees — the app relaunched, and one row
        // in the list is gold.
        await reloadApp();
        await waitForEmails();
        await openOldest(account);
        // The vault copy stays under INBOX and re-derives from the vault.
        await browser.waitUntil(async () => !!(await rowFor(subject))?.state, {
          timeout: 60_000, interval: 300,
          timeoutMsg: `"${subject}" lost its vault row after the move`,
        });

        // Watch it across the reconcile, not once.
        const seen = await iconsSeenFor(subject, 6_000);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.filter((id) => id.startsWith('local-only'))).toEqual([]);
        expect(seen.some((id) => id.startsWith('archived'))).toBe(true);

        // And the viewer says the same about the same message.
        expect(await openRow(subject)).toBe(true);
        await browser.waitUntil(async () => !!(await bandText()), {
          timeout: 30_000, interval: 200, timeoutMsg: 'Custody band never rendered',
        });
        const band = await bandText();
        expect(band).toContain('Saved in your vault');
        // The contradiction, in the words it used to print.
        expect(band).not.toContain('only copy');
        expect(band).not.toContain('Deleted from the server');

        // ONE statement, not two. Controlled by the total: rows still carry
        // glyphs, so a zero here cannot be a testid that stopped matching.
        expect(await totalIconCount()).toBeGreaterThan(0);
        expect(await viewerIconCount()).toBe(0);
      });

      it('never flashes gold while a Move in this app is on its way to the server', async function () {
        const subject = OWN_SUBJECT;
        await deliverOwn(account);
        await browser.waitUntil(async () => {
          await openOldest(account);
          await browser.execute(() => window.__MAIL_STORE__.getState().loadEmails());
          return !!(await rowFor(subject));
        }, { timeout: 60_000, interval: 500, timeoutMsg: `"${subject}" never reached ${account}'s INBOX` });
        await archive(subject);

        await pickRow(subject);
        expect(await clickSelectionAction('move')).toBe(true);
        await browser.waitUntil(async () => browser.execute(() =>
          !!document.querySelector('[data-testid="move-to-folder-dropdown"]')), {
          timeout: 10_000, interval: 200, timeoutMsg: 'Move-to-folder dropdown never opened',
        });
        // Every frame of the source list from the click on, read in the page: a
        // state that lives for one frame is what this looks for.
        const picked = await browser.execute((wanted) => {
          const seen = window.__MOVE_ICONS__ = [];
          const read = () => {
            for (const row of document.querySelectorAll('[data-testid="email-row"]')) {
              if ((row.querySelector('[data-testid="row-subject"]')?.textContent || '').trim() !== wanted) continue;
              const state = row.querySelector('[data-testid="msg-state-icon"]')?.dataset.state;
              if (state && !seen.includes(state)) seen.push(state);
            }
            if (window.__MOVE_ICONS__ === seen) requestAnimationFrame(read);
          };
          read();
          const bin = document.querySelector('[data-testid="move-folder-option"][data-path="Trash"]');
          bin?.click();
          return !!bin;
        }, subject);
        expect(picked).toBe(true);
        // The message is in the Bin when the server has answered, and its vault copy with it.
        const settled = await iconsSeenFor(subject, 6_000);
        await switchToFolder(account, 'Trash');
        await showRow(subject);
        await browser.waitUntil(async () => !!(await rowFor(subject))?.state?.startsWith('archived'), {
          timeout: 60_000, interval: 300, timeoutMsg: `"${subject}" never arrived in the Bin with its vault copy`,
        });
        const seen = await browser.execute(() => {
          const all = window.__MOVE_ICONS__;
          delete window.__MOVE_ICONS__;
          return all;
        });
        // Read at least once, on the row as it was when Move was chosen.
        expect(seen.some((id) => id.startsWith('archived'))).toBe(true);
        expect([...seen, ...settled].filter((id) => id.startsWith('local-only'))).toEqual([]);
      });
    });
  }

  describe('after this app deletes the server copy', function () {
    it('turns the row gold and has the viewer say so too', async function () {
      await openOldest(LUKE);
      const candidates = (await listRows()).filter((r) => LUKE_MAIL.test(r.subject) && !r.state?.startsWith('archived'));
      expect(candidates.length).toBeGreaterThan(0);
      const subject = candidates[candidates.length - 1].subject;

      await archive(subject);

      await pickRow(subject);
      expect(await clickSelectionAction('deleteServer')).toBe(true);
      await confirmWith('Delete from server');

      await browser.waitUntil(async () => !!(await rowFor(subject))?.state?.startsWith('local-only'), {
        timeout: 60_000, interval: 500,
        timeoutMsg: `"${subject}" never became a local-only row after Delete from server`,
      });

      expect(await openRow(subject)).toBe(true);
      await browser.waitUntil(async () => !!(await bandText()), {
        timeout: 30_000, interval: 200, timeoutMsg: 'Custody band never rendered after the delete',
      });

      const band = await bandText();
      expect(band).toContain('only copy');
      // Says who removed it, and does not claim to speak for folders it never
      // looked in — the server may well still hold a copy in its own Bin.
      expect(band).toContain('You deleted the server copy');
      expect(band).not.toContain('Nothing else has it');
    });
  });

  /**
   * "Is this Message-ID anywhere?" — the question the gold colour was written
   * for, asked of the server across every folder.
   *
   * The pair below is the whole feature. The first case is the one that used to
   * be got wrong: a message that left INBOX and is alive in the Bin. Nothing
   * derived from a mailbox can tell it apart from a message someone deleted for
   * good, which is why gold was withdrawn from both. The second is the case the
   * withdrawal cost: a server copy destroyed by somebody else, discoverable
   * only by looking in every folder and finding none.
   *
   * Run them in this order and the first is a negative control for the second —
   * a probe that only ever searched INBOX would report the Bin message absent
   * and fail here, before it got the chance to pass there for the wrong reason.
   */
  describe('asking the server about every folder', function () {
    // Carried between the last two cases: the reload has to bring back the
    // verdict for THIS message, not merely find some gold row somewhere.
    let sweptSubject = null;

    /**
     * The quiet vault row the first case in this file already left behind:
     * archived here, server copy moved to the Bin, verdict re-derived after a
     * reload. Reused rather than made again — `saveEmailLocally` fails outright
     * for a message the vault has already cached ("Email UID N not found in
     * Maildir": `isEmailSaved` says yes off `maildir_exists`, `archiveEmail`
     * says no off `maildir_list`), and by the seventh case of a session most
     * rows are cached. That bug is not this feature's, and reproducing it here
     * would only hide the sweep.
     *
     * `archived*`, not "not server-only": by now one LUKE row is gold, and
     * `local-only` is an archived state whose id does not begin with "archived".
     */
    async function binnedVaultRow(account, subjectRe) {
      await openOldest(account);
      const row = (await listRows()).find((r) => subjectRe.test(r.subject) && r.state?.startsWith('archived'));
      expect(`${row?.subject}`).toMatch(subjectRe);
      return row.subject;
    }

    /** Open the row, then run the sweep for it and hand back the verdict. */
    async function openAndCheck(account, subject) {
      expect(await openRow(subject)).toBe(true);
      await browser.waitUntil(async () => !!(await bandText()), {
        timeout: 30_000, interval: 200, timeoutMsg: 'Custody band never rendered',
      });
      return probeServer(account, subject);
    }

    it('finds the copy the mailbox lost, in the folder that has it', async function () {
      const subject = await binnedVaultRow(LUKE, LUKE_MAIL);
      const verdict = await openAndCheck(LUKE, subject);

      // The sweep visited the Bin. A probe scoped to the active mailbox — the
      // derivation this whole feature replaces — would have said "absent".
      expect(verdict).toMatchObject({ state: 'present' });
      expect(`${verdict.locations?.[0]?.mailbox}`).toMatch(/Trash|Bin/i);
      const band = await bandText();
      expect(band).toContain('Saved in your vault');
      expect(band).not.toContain('only copy');
    });

    it('turns the row gold when someone else deleted the server copy', async function () {
      // A second account, because the claim is per-account and the first
      // version of this bug only appeared on a switch.
      const subject = await binnedVaultRow(YODA, /^Yoda message \d+$/);
      sweptSubject = subject;

      // Now take it off the server without telling the app. No `serverDeleted`
      // stamp exists for this — the app was never asked to delete anything.
      // The Bin is where the first case in this file left the server copy.
      await expungeBehindTheApp(2, YODA, 'Trash', subject);

      const verdict = await openAndCheck(YODA, subject);
      // The probe reports WHY it could not answer (`reason`, `failed`); the
      // object diff prints it, or a red here says only "not gold" and the next
      // run is another nine minutes.
      expect(verdict).toMatchObject({ state: 'absent' });

      await browser.waitUntil(async () => !!(await rowFor(subject))?.state?.startsWith('local-only'), {
        timeout: 60_000, interval: 300,
        timeoutMsg: `"${subject}" never went gold after the sweep — the band said `
          + `${JSON.stringify(await bandText())}, the sweep said ${JSON.stringify(verdict)}`,
      });

      const band = await bandText();
      expect(band).toContain('only copy');
      // The sentence the colour was written for — and it may say "nothing else
      // has it" here, unlike the app's own delete, because the sweep looked in
      // All Mail, the Bin and every other folder before saying so.
      expect(band).toContain('Someone else deleted the server copy');
      expect(band).toContain('Nothing else has it');
    });

    it('keeps the verdict across a reload — it is on disk, not in the session', async function () {
      // The stamp lives on the vault's index entry. An in-memory one would die
      // with the session and the row would go quiet on the next launch, which
      // is the same silence the original bug produced.
      await reloadApp();
      await waitForEmails();
      await openOldest(YODA);

      expect(sweptSubject).toBeTruthy();
      const gold = await browser.waitUntil(async () => {
        const row = await rowFor(sweptSubject);
        return row?.state?.startsWith('local-only') ? row : false;
      }, {
        timeout: 60_000, interval: 300,
        timeoutMsg: `"${sweptSubject}" did not come back gold after a reload`,
      });
      expect(gold.state).toMatch(/^local-only/);
    });

    // All Inboxes opens on each account's last list as drawn, vault rows included. Taken for server
    // rows there, they hid the vault's own and the mark was gone until the account was opened again.
    it('keeps the verdict in All Inboxes, opened and refreshed', async function () {
      expect(sweptSubject).toBeTruthy();
      // Among the rows the account's window saves as it is left, or this proves nothing.
      expect(await browser.execute((subject) => {
        const s = window.__MAIL_STORE__.getState();
        const at = s.sortedEmails.findIndex((e) => e.subject === subject);
        return { listed: at >= 0 && at < 50, source: s.sortedEmails[at]?.source };
      }, sweptSubject)).toEqual({ listed: true, source: 'local-only' });

      expect(await browser.execute((subject) => {
        const store = window.__MAIL_STORE__;
        const sources = window.__ONLY_COPY_SOURCES__ = [];
        window.__ONLY_COPY_STOP__ = store.subscribe((s, prev) => {
          if (s.activeMailbox !== 'UNIFIED' || s.sortedEmails === prev.sortedEmails) return;
          const source = s.sortedEmails.find((e) => e.subject === subject)?.source;
          if (source && !sources.includes(source)) sources.push(source);
        });
        const btn = document.querySelector('[data-testid="all-inboxes-btn"]');
        btn?.click();
        return !!btn;
      }, sweptSubject)).toBe(true);
      await browser.waitUntil(() => browser.execute((subject) => {
        const s = window.__MAIL_STORE__.getState();
        return s.activeMailbox === 'UNIFIED' && !s.loadingProgress && s.sortedEmails.some((e) => e.subject === subject);
      }, sweptSubject), { timeout: 60_000, interval: 300, timeoutMsg: `"${sweptSubject}" never showed in All Inboxes` });
      // Resolves once the vault's rows are in too.
      const refreshed = await browser.executeAsync((done) => {
        window.__MAIL_STORE__.getState().loadUnifiedInbox(null, 'INBOX').then(() => done('ok'), (e) => done(String(e)));
      });
      expect(refreshed).toBe('ok');

      const sources = await browser.execute(() => {
        window.__ONLY_COPY_STOP__();
        const seen = window.__ONLY_COPY_SOURCES__;
        delete window.__ONLY_COPY_STOP__;
        delete window.__ONLY_COPY_SOURCES__;
        return seen;
      });
      expect(sources).toEqual(['local-only']);
      await showRow(sweptSubject);
      await browser.waitUntil(async () => (await rowFor(sweptSubject))?.state?.startsWith('local-only'), {
        timeout: 15_000, interval: 300, timeoutMsg: `"${sweptSubject}" carries no "only copy" mark in All Inboxes`,
      });
    });

    /**
     * A proof belongs to one message, and archiving a DIFFERENT one must not
     * spend it.
     *
     * Every workflow that writes the vault rebuilds `localEmails` for the whole
     * mailbox afterwards, and `custodySource` derives the row's colour from
     * `_origin` / `serverDeleted` / `serverAbsent` on those very rows. The
     * rebuild used to come from bare `db.getLocalEmails`, which builds rows out
     * of `.eml` headers and knows nothing about local-index.json — so one
     * archive re-derived every other row in the mailbox as an ordinary vault
     * copy and the gold went out, silently, until something else happened to
     * call `getArchivedEmails`.
     *
     * It has to be `archiveRowButton`, not `archive`: the selection bar's bulk
     * path reads the index first and was never capable of losing the stamp.
     * The first version of this case used the bar and passed against the bug.
     *
     * Placed last on purpose: it needs a mailbox that already holds a row with
     * real proof behind it, and the sweep above just left one.
     */
    it('does not spend that verdict when the next message is archived', async function () {
      expect(sweptSubject).toBeTruthy();
      await openOldest(YODA);

      // The oldest message that is neither the gold row nor already
      // in the vault — oldest for the same reason the first case in this file
      // takes the oldest, and not-yet-archived because `saveEmailLocally`
      // fails outright on a message the vault has already cached.
      const subjectOf = (r) => r.subject.match(/^Yoda message \d+$/)?.[0] || null;
      const fresh = (await listRows()).filter((r) => {
        const s = subjectOf(r);
        return s && s !== sweptSubject && !r.state?.startsWith('archived') && !r.state?.startsWith('local-only');
      });
      expect(fresh.length).toBeGreaterThan(0);
      await archiveRowButton(subjectOf(fresh[fresh.length - 1]));

      // Sampled across the re-derivation rather than read once after it: the
      // quiet frame arrives WITH the rebuilt list, so a single settled read
      // taken a moment later can miss it entirely.
      const seen = await iconsSeenFor(sweptSubject, 6_000);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.filter((id) => !id.startsWith('local-only'))).toEqual([]);

      // And the viewer agrees, from the same rows the list derived.
      expect(await openRow(sweptSubject)).toBe(true);
      await browser.waitUntil(async () => !!(await bandText()), {
        timeout: 30_000, interval: 200, timeoutMsg: 'Custody band never rendered after the second archive',
      });
      expect(await bandText()).toContain('only copy');
    });

    /**
     * The same theft, by the opposite workflow: taking a message OUT of the
     * vault must not spend another message's proof either.
     *
     * `removeLocalEmail` rebuilds `localEmails` from bare `db.getLocalEmails`
     * with no index read in front of it at all — not even the
     * `readLocalEmailIndex` fallback the archive paths have. So it is the
     * strictest witness in this file for the stamp inside `getLocalEmails`:
     * there is no second source it could accidentally get custody from.
     *
     * And unlike Archive, the selection bar is the RIGHT control here.
     * `handleUnarchive` loops `removeLocalEmail` per uid — the bar and the row
     * menu reach the same unsafe rebuild, so the bulk path proves as much as
     * the single one and is the easier click.
     *
     * Runs last: it needs both a gold row and an ordinary archived row to take
     * away, and the case above leaves exactly that pair behind.
     */
    it('does not spend that verdict when a different message leaves the vault', async function () {
      expect(sweptSubject).toBeTruthy();
      await openOldest(YODA);

      const subjectOf = (r) => r.subject.match(/^Yoda message \d+$/)?.[0] || null;
      // Archived but NOT gold — unarchiving the proven row would destroy the
      // very thing under test, and `handleUnarchive` filters the selection to
      // archived uids, so a non-archived pick would make this a no-op that
      // passes against anything.
      const victim = (await listRows()).find((r) => {
        const t = subjectOf(r);
        return t && t !== sweptSubject && r.state?.startsWith('archived');
      });
      expect(victim).toBeTruthy();
      const victimSubject = subjectOf(victim);

      await pickRow(victimSubject);
      // Bulk unarchive asks first now — it removes the vault copy.
      expect(await clickSelectionAction('unarchive')).toBe(true);
      await confirmWith('Remove from vault');
      await browser.waitUntil(async () => {
        const r = await rowFor(victimSubject);
        return !!r && !r.state?.startsWith('archived');
      }, {
        timeout: 60_000, interval: 300,
        timeoutMsg: `"${victimSubject}" never left the vault`,
      });

      // Sampled across the re-derivation, not read once after it — same reason
      // as the case above: the quiet frame arrives WITH the rebuilt list.
      const seen = await iconsSeenFor(sweptSubject, 6_000);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.filter((id) => !id.startsWith('local-only'))).toEqual([]);

      expect(await openRow(sweptSubject)).toBe(true);
      await browser.waitUntil(async () => !!(await bandText()), {
        timeout: 30_000, interval: 200, timeoutMsg: 'Custody band never rendered after the unarchive',
      });
      expect(await bandText()).toContain('only copy');
    });

    /**
     * The last of the three unguarded rebuilds: `purgeEverywhere`.
     *
     * It refreshes the active group with a bare `db.getLocalEmails` in a
     * `Promise.all` beside the two id-set reads, so — like `saveEmailLocally`
     * and `removeLocalEmail` — it had no way to learn custody before the stamp
     * moved inside `getLocalEmails`. Destroying one message must not quietly
     * downgrade the claim the app makes about a different one, and this is the
     * workflow where that claim matters most: the row it leaves alone really is
     * the only copy in existence.
     *
     * Bar → "Delete everywhere" → the confirmation sheet's own button.
     *
     * Runs last, and archives its own victim first: the cases above have spent
     * most of yoda's healthy messages, and 907/908/909 are the fault fixtures.
     */
    it('does not spend that verdict when another message is destroyed everywhere', async function () {
      expect(sweptSubject).toBeTruthy();
      await openOldest(YODA);

      const subjectOf = (r) => r.subject.match(/^Yoda message \d+$/)?.[0] || null;
      const candidates = (await listRows()).filter((r) => {
        const t = subjectOf(r);
        return t && t !== sweptSubject && !r.state?.startsWith('local-only');
      });
      expect(candidates.length).toBeGreaterThan(0);
      const victimSubject = subjectOf(candidates[candidates.length - 1]);

      // Give it a vault copy first, so "everywhere" has all three places to
      // reach. A purge of a server-only row exercises the same rebuild, but it
      // would not be the case anyone means by this button.
      if (!(await rowFor(victimSubject))?.state?.startsWith('archived')) {
        await archiveRowButton(victimSubject);
      }

      await pickRow(victimSubject);
      expect(await clickSelectionAction('deleteEverywhere')).toBe(true);
      await confirmWith('Delete everywhere');

      await browser.waitUntil(async () => !(await rowFor(victimSubject)) && !(await listHolds(victimSubject)), {
        timeout: 60_000, interval: 300,
        timeoutMsg: `"${victimSubject}" was never destroyed`,
      });

      // Sampled across the re-derivation, not read once after it — same reason
      // as the two cases above.
      const seen = await iconsSeenFor(sweptSubject, 6_000);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.filter((id) => !id.startsWith('local-only'))).toEqual([]);

      expect(await openRow(sweptSubject)).toBe(true);
      await browser.waitUntil(async () => !!(await bandText()), {
        timeout: 30_000, interval: 200, timeoutMsg: 'Custody band never rendered after the purge',
      });
      expect(await bandText()).toContain('only copy');
    });
  });
});
