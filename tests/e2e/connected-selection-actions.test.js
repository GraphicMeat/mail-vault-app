/**
 * E2E Test: SelectionActionBar — every action changes the list
 *
 * connected-email-list.test.js proves the bar and its buttons render. This spec
 * proves each button's *effect* lands on the rendered rows: mark read/unread
 * repaint the row, archive flips its source icon, move and delete remove it.
 *
 * The regression it exists for: marking a selection as read updated the store's
 * `emails` but not the memoized `sortedEmails`/thread objects the rows render,
 * so the row kept its unread styling until something else forced a re-derive.
 *
 * Runs against the mock IMAP server in an isolated HOME, so the destructive
 * paths (move, delete) really run.
 */

import { waitForApp, waitForEmails, switchToFolder, sidebarHasFolder } from './helpers.js';
import { clickSelectionAction, confirmSelectionDialog } from './selectionBar.js';
import { listRows, showRow, toggleRows } from './listRows.js';

describe('Selection Action Bar effects', function () {
  this.timeout(120_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await switchToFolder('luke@mock.test', 'INBOX');
  });

  /**
   * Move needs a folder to move into. The account that activates first does so
   * before its credentials finish loading, its one folder fetch fails ("Password
   * missing"), and nothing retries it — that account then knows only INBOX for
   * the rest of the session, even across re-activation. Switch to whichever
   * account did get a folder list.
   */
  async function ensureMoveTargets() {
    // Unfolds the folder block first: opening an account folds it.
    const hasFolders = () => sidebarHasFolder('Archive');
    if (await hasFolders()) return;

    const clickAccount = (email) => browser.execute((needle) => {
      const sidebar = document.querySelector('[data-testid="sidebar"]');
      for (const el of sidebar.querySelectorAll('*')) {
        if (el.children.length === 0 && (el.textContent || '').trim() === needle) {
          el.click();
          return true;
        }
      }
      return false;
    }, email);

    for (const { email } of browser.mockAccounts) {
      if (!(await clickAccount(email))) continue;
      await browser.pause(4000);
      if (await hasFolders()) {
        await waitForEmails();
        return;
      }
    }
    throw new Error('No account ever listed a folder to move into');
  }

  // ── row helpers ──────────────────────────────────────────────────────────
  // Rows are virtualized and recycled, so nothing may be held across a render.
  // The mock subject ("Luke message 7") is the stable handle — matched whole,
  // since "Luke message 1" is a prefix of "Luke message 19".

  const SUBJECT_RE = /^(?:Luke|Vader|Mock|Archived|Sent) message \d+$/;

  // `archived` is every `archived*` state, the `-server-unknown` variant
  // included: it means "archived, server copy unproven".
  const rows = async () => (await listRows())
    .filter((r) => SUBJECT_RE.test(r.subject))
    .map((r) => ({ ...r, archived: !!r.state?.startsWith('archived') }));

  /** Subjects of the first `count` rows on screen matching a predicate. */
  async function pickSubjects(predicate, count = 1) {
    return (await rows()).filter(predicate).map(r => r.subject).slice(0, count);
  }

  /** Bring the numbered messages on screen: the special fixtures are newer and fill the first screen. */
  async function showNumbered() {
    const subjects = await browser.execute((source) => {
      const re = new RegExp(source);
      return (window.__MAIL_STORE__?.getState?.().sortedEmails || []).map((e) => e.subject || '').filter((s) => re.test(s));
    }, SUBJECT_RE.source);
    expect(subjects.length).toBeGreaterThan(4);
    await showRow(subjects[4]);
  }

  const rowFor = async (subject) => (await rows()).find(r => r.subject === subject);

  const toggleRow = async (subject) => (await toggleRows(subject)) === 1;

  const waitForRow = (subject, predicate, msg) => browser.waitUntil(
    async () => {
      const row = await rowFor(subject);
      return row ? predicate(row) : false;
    },
    { timeout: 20_000, interval: 300, timeoutMsg: msg },
  );

  const waitForRowGone = (subject, msg) => browser.waitUntil(
    async () => (await rowFor(subject)) === undefined,
    { timeout: 20_000, interval: 500, timeoutMsg: msg },
  );

  /**
   * The rows, not the bar's presence: the bar leaves through a framer-motion
   * exit animation, and on a runner whose window is occluded the rAF that drives
   * it never fires, so the node lingers with stale text. The rows are plain
   * React state and tell the truth about the selection either way.
   */
  const waitForNothingSelected = () => browser.waitUntil(
    async () => (await listRows()).every((r) => !r.selected),
    {
      timeout: 10_000,
      interval: 200,
      timeoutMsg: 'Rows still selected — the action did not clear the selection',
    },
  );

  const waitForText = (needle, msg) => browser.waitUntil(
    async () => browser.execute((t) => document.body.innerText.includes(t), needle),
    { timeout: 30_000, interval: 300, timeoutMsg: msg },
  );

  // ── mark as read / unread ────────────────────────────────────────────────

  it('marks a selected row as read and repaints it', async function () {
    await showNumbered();
    const [subject] = await pickSubjects(r => r.unread && !r.archived);
    expect(subject).toBeDefined();

    expect(await toggleRow(subject)).toBe(true);
    expect(await clickSelectionAction('markRead')).toBe(true);

    await waitForRow(subject, r => !r.unread, `Row "${subject}" still styled unread after Mark as read`);
    await waitForNothingSelected();
  });

  it('marks a row back as unread', async function () {
    const [subject] = await pickSubjects(r => !r.unread && !r.archived);
    expect(subject).toBeDefined();

    expect(await toggleRow(subject)).toBe(true);
    expect(await clickSelectionAction('markUnread')).toBe(true);

    await waitForRow(subject, r => r.unread, `Row "${subject}" never returned to unread styling`);
    await waitForNothingSelected();
  });

  it('marks several selected rows as read in one action', async function () {
    let subjects = await pickSubjects(r => r.unread && !r.archived, 2);
    // The mock server lives for the whole run and specs before this one read
    // mail in this INBOX, so in a full suite fewer than two rows may still be
    // unread. Make them unread here rather than inherit them.
    if (subjects.length < 2) {
      const extra = await pickSubjects(r => !r.unread && !r.archived, 2 - subjects.length);
      for (const s of extra) expect(await toggleRow(s)).toBe(true);
      expect(await clickSelectionAction('markUnread')).toBe(true);
      for (const s of extra) {
        await waitForRow(s, r => r.unread, `Row "${s}" never became unread to start from`);
      }
      await waitForNothingSelected();
      subjects = await pickSubjects(r => r.unread && !r.archived, 2);
    }
    expect(subjects.length).toBe(2);

    for (const s of subjects) expect(await toggleRow(s)).toBe(true);
    expect(await clickSelectionAction('markRead')).toBe(true);

    for (const s of subjects) {
      await waitForRow(s, r => !r.unread, `Row "${s}" still styled unread after bulk Mark as read`);
    }
    await waitForNothingSelected();
  });

  // ── archive / unarchive ──────────────────────────────────────────────────

  it('archives a selected row and flips its source icon to local', async function () {
    const [subject] = await pickSubjects(r => !r.archived);
    expect(subject).toBeDefined();

    expect(await toggleRow(subject)).toBe(true);
    expect(await clickSelectionAction('archive')).toBe(true);

    await waitForRow(subject, r => r.archived, `Row "${subject}" never showed the archived icon`);
    // The icon flips on the first progress event, before the download finishes.
    // Unarchiving mid-flight would race the archive's own completion write.
    await waitForText('Archived Successfully', 'Archive never reported completion');
  });

  it('unarchives it again', async function () {
    const [subject] = await pickSubjects(r => r.archived);
    expect(subject).toBeDefined();

    expect(await toggleRow(subject)).toBe(true);
    // Bulk unarchive asks first now — it removes the vault copy.
    expect(await clickSelectionAction('unarchive')).toBe(true);
    expect(await confirmSelectionDialog()).toBe(true);

    await waitForRow(subject, r => !r.archived, `Row "${subject}" still shows as archived after Unarchive`);
  });

  // ── move ─────────────────────────────────────────────────────────────────

  it('moves a selected row to another folder and drops it from the list', async function () {
    await ensureMoveTargets();
    // The archive above still says so for four seconds, in the panel the move uses.
    await browser.waitUntil(() => browser.execute(() => !document.querySelector('[data-testid="bulk-save-progress"]')),
      { timeout: 15_000, interval: 200, timeoutMsg: 'the panel of an earlier archive never went away' });

    const subjects = await pickSubjects(r => !r.archived, 2);
    expect(subjects.length).toBe(2);

    for (const s of subjects) expect(await toggleRow(s)).toBe(true);
    // A conversation row brings all its messages, and the toast counts those.
    const moving = await browser.execute(() => window.__MAIL_STORE__.getState().selectedEmailIds.size);
    expect(moving).toBeGreaterThanOrEqual(2);
    expect(await clickSelectionAction('move')).toBe(true);
    await browser.waitUntil(
      async () => browser.execute(() =>
        document.querySelector('[data-testid="move-to-folder-dropdown"]')?.offsetHeight > 0),
      { timeout: 10_000, interval: 200, timeoutMsg: 'Move-to-folder dropdown never opened' },
    );

    // Move is a menu entry under the default configuration, so `moveButtonRef`
    // points into the popover that is closing as the dropdown opens. Anchoring
    // to it put the dropdown 188px left of the control the user actually
    // pressed — far enough to hang off the bar, close enough that a hit test on
    // the dropdown's own option still passed. Assert where it is anchored, not
    // only that something can click it.
    const anchored = await browser.execute(() => {
      const bar = document.querySelector('[data-testid="selection-action-bar"]');
      const pressed = bar.querySelector('[data-quick-action="move"]')
        || bar.querySelector('.quick-actions-trigger');
      const dropdown = document.querySelector('[data-testid="move-to-folder-dropdown"]');
      if (!pressed || !dropdown) return null;
      const box = dropdown.getBoundingClientRect();
      return {
        pressed: Math.round(pressed.getBoundingClientRect().left),
        // Where it rests: it grows from 95% about its centre, so its left edge starts 6px in.
        dropdown: Math.round(box.left + box.width / 2 - dropdown.offsetWidth / 2),
      };
    });
    expect(anchored).not.toBe(null);
    expect(Math.abs(anchored.dropdown - anchored.pressed)).toBeLessThanOrEqual(4);

    // The wait above is satisfied by a dropdown nothing can click: the bar's
    // inner div scrolls horizontally, an auto overflow-x makes overflow-y auto
    // too, and the box above the bar was clipped away while still mounting and
    // still measuring non-zero. Only a hit test tells them apart, and it names
    // whatever it hit instead, so the red points at the clipper.
    const hit = await browser.execute(() => {
      const dropdown = document.querySelector('[data-testid="move-to-folder-dropdown"]');
      const option = dropdown && dropdown.querySelector('[data-testid="move-folder-option"]');
      if (!option) return 'the dropdown listed no folder option';
      const r = option.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const at = document.elementFromPoint(cx, cy);
      if (!at) return `nothing at all sits at (${cx}, ${cy})`;
      if (dropdown.contains(at)) return 'visible';
      return `(${cx}, ${cy}) belongs to <${at.tagName.toLowerCase()} class="${String(at.getAttribute('class') || '')}">`;
    });
    expect(hit).toBe('visible');

    // A move is several round trips with the rows still in the list; the
    // progress panel is the only thing that says it is happening. It goes the
    // moment the move is done, sooner than a poll comes round, so watch for it.
    await browser.execute(() => {
      window.__e2eMovePanel = null;
      const look = () => {
        const el = document.querySelector('[data-testid="bulk-save-progress"][data-mode="move"]');
        if (el) window.__e2eMovePanel = (el.textContent || '').trim();
      };
      window.__e2eMoveWatch = new MutationObserver(look);
      window.__e2eMoveWatch.observe(document.body, { childList: true, subtree: true });
    });

    const picked = await browser.execute(() => {
      const dropdown = document.querySelector('[data-testid="move-to-folder-dropdown"]');
      for (const btn of dropdown.querySelectorAll('button')) {
        if ((btn.textContent || '').trim() === 'Archive') { btn.click(); return 'Archive'; }
      }
      return [...dropdown.querySelectorAll('button')].map(b => b.textContent.trim()).join('|');
    });
    expect(picked).toBe('Archive');

    // Then the undo toast names what moved and where, on screen and uncovered.
    await browser.waitUntil(
      async () => browser.execute((label) => {
        const el = document.querySelector('[data-testid="undo-toast"]');
        if (!el || !(el.offsetHeight > 0) || !(el.textContent || '').includes(label)) return false;
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
        return !!at && el.contains(at);
      }, `Moved ${moving} messages to Archive`),
      { timeout: 10_000, interval: 100, timeoutMsg: 'No toast on screen named the finished move' },
    );
    const panel = await browser.execute(() => {
      window.__e2eMoveWatch.disconnect();
      return window.__e2eMovePanel;
    });
    expect(panel).toContain('Moving');

    for (const s of subjects) {
      await waitForRowGone(s, `Row "${s}" is still in the list after being moved`);
    }
  });

  // ── delete ───────────────────────────────────────────────────────────────

  it('deletes a selected row from the server and drops it from the list', async function () {
    const [subject] = await pickSubjects(r => !r.archived);
    expect(subject).toBeDefined();

    expect(await toggleRow(subject)).toBe(true);
    expect(await clickSelectionAction('deleteServer')).toBe(true);
    // Outside Trash the delete is a move to Trash (owner decision 1), and the
    // confirmation says so; the permanent wording is for a delete inside Trash.
    await waitForText('goes to Trash on the server', 'Delete confirmation never appeared');

    // The bar's own trigger carries a title; the popover's confirm button does not.
    const confirmed = await browser.execute(() => {
      for (const btn of document.querySelectorAll('button')) {
        if ((btn.textContent || '').trim() === 'Delete from server' && btn.offsetHeight > 0 &&
            !btn.getAttribute('title')) {
          btn.click();
          return true;
        }
      }
      return false;
    });
    expect(confirmed).toBe(true);

    await waitForRowGone(subject, `Row "${subject}" is still in the list after being deleted`);
  });
});
