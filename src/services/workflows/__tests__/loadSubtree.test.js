/**
 * Clicking a folder that has children lists the whole branch.
 *
 * There is no server primitive for "everything under here" — `UID SEARCH ALL`
 * is unusable (src-core/src/imap/mod.rs), and loadEmails is single-mailbox by
 * construction. So this fans the existing per-mailbox lister across the branch
 * and merges, the way the search fan-out already does.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ACCOUNT = { id: 'acct-1', email: 'a@b.c', password: 'x', imapHost: 'h', imapPort: 993 };

const box = (path, extra = {}) => ({
  path, name: path.split('/').pop(), delimiter: '/', noselect: false, children: [], ...extra,
});
const MAILBOXES = [
  box('INBOX'),
  box('Kunden'),
  box('Kunden/Company XY'),
  box('Kunden/Company XY/Invoices'),
  box('Kunden/Sammelmappe', { noselect: true }),
  box('Kunden/Sammelmappe/Real'),
  box('Kunden-Alt'),
];

let state;
let setCalls;
vi.mock('../../../stores/mailStore', () => ({
  useMailStore: {
    getState: () => state,
    setState: (patch) => {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
      setCalls.push(next);
    },
  },
}));
vi.mock('../../authUtils', () => ({
  hasValidCredentials: () => true,
  ensureFreshToken: (a) => Promise.resolve(a),
}));

let statusByMailbox;
let emailsByMailbox;
let failIn;
let gate;
let statusCalls;
let fetchCalls;
let limits;
vi.mock('../../api', () => ({
  checkMailboxStatus: async (_a, mailbox) => {
    statusCalls.push(mailbox);
    if (failIn.has(mailbox)) throw new Error(`SELECT ${mailbox} failed`);
    return { exists: statusByMailbox[mailbox] ?? 0, uidValidity: 1, uidNext: 99 };
  },
  // Newest first, a page at a time, as the server reads it.
  fetchEmails: async (_a, mailbox, page = 1, limit = 200) => {
    fetchCalls.push(mailbox);
    limits.push([mailbox, page, limit]);
    if (gate && gate.mailbox === mailbox) await gate.promise;
    if (failIn.has(mailbox)) throw new Error(`SELECT ${mailbox} failed`);
    const all = emailsByMailbox[mailbox] || [];
    const emails = all.slice((page - 1) * limit, page * limit);
    return { emails, total: all.length, hasMore: all.length > page * limit };
  },
}));

const msg = (uid, day) => ({
  uid, subject: `m${uid}`, flags: [], from: { address: 's@x.y' },
  date: `2026-08-${String(day).padStart(2, '0')}T10:00:00Z`,
});

const { loadSubtree, loadMoreSubtree, openFolder } = await import('../loadSubtree');

beforeEach(() => {
  statusByMailbox = {};
  emailsByMailbox = {};
  failIn = new Set();
  gate = null;
  statusCalls = [];
  fetchCalls = [];
  limits = [];
  setCalls = [];
  state = {
    accounts: [ACCOUNT],
    activeAccountId: ACCOUNT.id,
    activeMailbox: 'INBOX',
    mailboxScope: null,
    mailboxes: MAILBOXES,
    emails: [],
    localEmails: [],
    savedEmailIds: new Set(),
    totalEmails: 0,
    loading: false,
    updateSortedEmails: vi.fn(),
    activateAccount: vi.fn().mockResolvedValue(undefined),
    loadSubtree: vi.fn().mockResolvedValue(undefined),
  };
});

describe('loadSubtree', () => {
  it('scopes the list to the branch, leaving out a container the server will not open', async () => {
    await loadSubtree(ACCOUNT.id, 'Kunden');

    expect(state.activeMailbox).toBe('Kunden');
    expect(state.mailboxScope.root).toBe('Kunden');
    expect(state.mailboxScope.paths).toEqual([
      'Kunden', 'Kunden/Company XY', 'Kunden/Company XY/Invoices', 'Kunden/Sammelmappe/Real',
    ]);
  });

  it('does not let the branch swallow a sibling whose name it prefixes', async () => {
    await loadSubtree(ACCOUNT.id, 'Kunden');
    expect(state.mailboxScope.paths).not.toContain('Kunden-Alt');
  });

  it('counts what the server says is in the whole branch, not what it fetched', async () => {
    statusByMailbox = {
      'Kunden': 3, 'Kunden/Company XY': 1200,
      'Kunden/Company XY/Invoices': 40, 'Kunden/Sammelmappe/Real': 7,
    };
    emailsByMailbox = { 'Kunden': [msg(1, 1)] };

    await loadSubtree(ACCOUNT.id, 'Kunden');

    expect(state.totalEmails).toBe(1250);
  });

  it('stamps every row with the folder it actually came from', async () => {
    emailsByMailbox = {
      'Kunden': [msg(1, 1)],
      'Kunden/Company XY': [msg(2, 2)],
    };

    await loadSubtree(ACCOUNT.id, 'Kunden');

    const byUid = Object.fromEntries(state.emails.map(e => [e.uid, e]));
    expect(byUid[1]._mailbox).toBe('Kunden');
    expect(byUid[2]._mailbox).toBe('Kunden/Company XY');
    expect(state.emails.every(e => e._accountId === ACCOUNT.id)).toBe(true);
  });

  it('merges the folders newest first', async () => {
    emailsByMailbox = {
      'Kunden': [msg(1, 5)],
      'Kunden/Company XY': [msg(2, 20)],
      'Kunden/Company XY/Invoices': [msg(3, 12)],
    };

    await loadSubtree(ACCOUNT.id, 'Kunden');

    expect(state.emails.map(e => e.uid)).toEqual([2, 3, 1]);
  });

  it('keeps the same uid from two folders as two rows', async () => {
    emailsByMailbox = {
      'Kunden': [msg(34, 5)],
      'Kunden/Company XY': [msg(34, 6)],
    };

    await loadSubtree(ACCOUNT.id, 'Kunden');

    expect(state.emails).toHaveLength(2);
    expect(state.emails.map(e => e._mailbox).sort()).toEqual(['Kunden', 'Kunden/Company XY']);
  });

  it('puts rows on screen as each folder answers, not only at the end', async () => {
    // A branch of 23 folders takes long enough that a list which fills only at
    // the end reads as a folder that found nothing.
    let release;
    gate = { mailbox: 'Kunden/Company XY/Invoices', promise: new Promise(r => { release = r; }) };
    emailsByMailbox = {
      'Kunden': [msg(1, 1)],
      'Kunden/Company XY': [msg(2, 2)],
      'Kunden/Company XY/Invoices': [msg(3, 3)],
    };

    const run = loadSubtree(ACCOUNT.id, 'Kunden');
    await vi.waitFor(() => expect(state.emails.length).toBeGreaterThan(0));
    const early = state.emails.length;
    release();
    await run;

    expect(early).toBeLessThan(state.emails.length);
  });

  it('does not lose 22 readable folders to one that is not', async () => {
    failIn = new Set(['Kunden/Company XY']);
    emailsByMailbox = {
      'Kunden': [msg(1, 1)],
      'Kunden/Company XY/Invoices': [msg(3, 3)],
    };

    await loadSubtree(ACCOUNT.id, 'Kunden');

    expect(state.emails.map(e => e.uid).sort()).toEqual([1, 3]);
    expect(state.loading).toBe(false);
  });

  it('stops when the account changed underneath it', async () => {
    let release;
    gate = { mailbox: 'Kunden', promise: new Promise(r => { release = r; }) };
    emailsByMailbox = { 'Kunden': [msg(1, 1)], 'Kunden/Company XY': [msg(2, 2)] };

    const run = loadSubtree(ACCOUNT.id, 'Kunden');
    await vi.waitFor(() => expect(fetchCalls).toContain('Kunden'));
    state.activeAccountId = 'someone-else';
    release();
    await run;

    expect(state.emails).toEqual([]);
  });

  it('keeps a flag the user wrote while a later folder was on the wire, through every later commit', async () => {
    // Each folder's commit rebuilds the list from the rows this load fetched
    // itself. A mark-read written between two commits (opening a message in the
    // half-filled list) must survive this one and the next.
    let release;
    gate = { mailbox: 'Kunden/Company XY', promise: new Promise(r => { release = r; }) };
    emailsByMailbox = {
      'Kunden': [msg(1, 1)],
      'Kunden/Company XY': [msg(2, 2)],
      'Kunden/Company XY/Invoices': [msg(3, 3)],
    };

    const run = loadSubtree(ACCOUNT.id, 'Kunden');
    await vi.waitFor(() => expect(fetchCalls).toContain('Kunden/Company XY'));
    // The user opens uid 1 of the first folder: marked read in the store.
    state = { ...state, emails: state.emails.map(e => e.uid === 1 ? { ...e, flags: ['\\Seen'] } : e) };
    release();
    await run;

    expect(state.emails.map(e => e.uid).sort()).toEqual([1, 2, 3]);
    expect(state.emails.find(e => e.uid === 1).flags).toEqual(['\\Seen']);
    expect(state.emails.find(e => e.uid === 2).flags).toEqual([]);
  });

  it('repaints the list after each folder, not only the store', async () => {
    // sortedEmails is recomputed by an explicit call, not derived — so a load
    // that writes `emails` and stops leaves the list showing the folder before.
    emailsByMailbox = { 'Kunden': [msg(1, 1)], 'Kunden/Company XY': [msg(2, 2)] };

    await loadSubtree(ACCOUNT.id, 'Kunden');

    expect(state.updateSortedEmails.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('drops the previous folder vault rows instead of showing them under the branch', async () => {
    state.localEmails = [{ uid: 500, _mailbox: 'INBOX', subject: 'from the folder before' }];

    await loadSubtree(ACCOUNT.id, 'Kunden');

    expect(state.localEmails).toEqual([]);
  });

  // Refresh, a sync that ended and a move out of the branch all read it again through here.
  describe('read again while it is on screen', () => {
    const open = async () => {
      emailsByMailbox = {
        'Kunden': [msg(1, 1), msg(2, 2)],
        'Kunden/Company XY': [msg(3, 3)],
        'Kunden/Company XY/Invoices': [msg(4, 4), msg(5, 5)],
      };
      statusByMailbox = { 'Kunden': 2, 'Kunden/Company XY': 1, 'Kunden/Company XY/Invoices': 2 };
      await loadSubtree(ACCOUNT.id, 'Kunden');
      setCalls = [];
    };
    const lengths = () => setCalls.filter(p => p.emails).map(p => p.emails.length);

    it('keeps its rows, the open message and the selection, and takes in new mail', async () => {
      await open();
      const reading = { selectedEmailId: 'x', selectedEmail: { uid: 3 }, selectedThread: { threadId: 't' }, selectedEmailIds: new Set(['x']) };
      state = { ...state, ...reading };
      emailsByMailbox['Kunden/Company XY'] = [msg(3, 3), msg(6, 6)];

      await loadSubtree(ACCOUNT.id, 'Kunden');

      expect(Math.min(...lengths())).toBe(5);
      expect(state.emails.map(e => e.uid)).toEqual([6, 5, 4, 3, 2, 1]);
      expect(state).toMatchObject(reading);
      expect(setCalls.some(p => p.loading || p.totalEmails === 0)).toBe(false);
    });

    it('takes out what a folder no longer lists, and keeps a folder that did not answer', async () => {
      await open();
      emailsByMailbox['Kunden'] = [msg(2, 2)];
      failIn = new Set(['Kunden/Company XY/Invoices']);

      await loadSubtree(ACCOUNT.id, 'Kunden');

      expect(state.emails.map(e => e.uid)).toEqual([5, 4, 3, 2]);
    });

    it('starts over when another branch is opened', async () => {
      await open();
      let release;
      gate = { mailbox: 'Kunden/Company XY', promise: new Promise(r => { release = r; }) };
      const run = loadSubtree(ACCOUNT.id, 'Kunden/Company XY');
      await vi.waitFor(() => expect(fetchCalls.at(-1)).toBe('Kunden/Company XY'));
      expect(state.emails).toEqual([]);
      release();
      await run;
      expect(state.emails.map(e => e.uid)).toEqual([5, 4, 3]);
    });
  });

  // One folder gives 200 rows at first. Read again, its list ended at the 200th once more: every new
  // mail took the oldest row out from under whoever was reading there.
  describe('with a folder longer than one read', () => {
    const minute = (uid) => ({ ...msg(uid, 1), date: new Date(1_700_000_000_000 + uid * 60_000).toISOString() });
    const upTo = (n) => Array.from({ length: n }, (_, i) => minute(n - i));
    const held = (path = 'Kunden') => state.emails.filter((e) => e._mailbox === path).map((e) => e.uid);
    const refresh = () => loadSubtree(ACCOUNT.id, 'Kunden');
    const open = async (n) => { emailsByMailbox.Kunden = upTo(n); await refresh(); };

    it('keeps the rows at its end when new mail arrives', async () => {
      await open(200);
      emailsByMailbox.Kunden = upTo(205);
      await refresh();
      // Rows 176 to 200 of the list that was being read.
      expect(held()).toEqual(expect.arrayContaining(upTo(25).map((r) => r.uid)));
      expect(held()).toHaveLength(205);
      await refresh();
      expect(held()).toEqual(upTo(205).map((r) => r.uid));
      expect(state.hasMoreEmails).toBe(false);
    });

    it('takes out what is gone, past the 200th row too, and grows with the new mail alone', async () => {
      await open(1000);
      emailsByMailbox.Kunden = upTo(1005).filter((r) => r.uid !== 803);
      await refresh();
      await refresh();
      expect(held()).not.toContain(803);
      expect(held()).toHaveLength(205);
      expect(held().at(-1)).toBe(800);
    });

    it('reads 200 more of the folder that ends first, and a refresh keeps them', async () => {
      emailsByMailbox['Kunden/Company XY'] = upTo(300).map((r) => ({ ...r, date: '2020-01-01T00:00:00Z' }));
      await open(450);
      expect(state.hasMoreEmails).toBe(true);
      expect([held().length, held('Kunden/Company XY').length]).toEqual([200, 200]);

      await loadMoreSubtree();
      expect([held().length, held('Kunden/Company XY').length]).toEqual([400, 200]);
      await loadMoreSubtree();
      expect(held()).toEqual(upTo(450).map((r) => r.uid));
      expect(state.hasMoreEmails).toBe(true);

      emailsByMailbox.Kunden = upTo(451);
      await refresh();
      expect(held()).toEqual(upTo(451).map((r) => r.uid));
      await loadMoreSubtree();
      expect(held('Kunden/Company XY')).toHaveLength(300);
      expect(state).toMatchObject({ hasMoreEmails: false, loadingMore: false });
    });

    it('skips no mail when rows were deleted from the list meanwhile', async () => {
      await open(450);
      const gone = new Set([450, 449, 448]);
      emailsByMailbox.Kunden = upTo(450).filter((r) => !gone.has(r.uid));
      state = { ...state, emails: state.emails.filter((e) => !gone.has(e.uid)) };
      for (let i = 0; i < 5 && state.hasMoreEmails; i++) await loadMoreSubtree();
      expect(held()).toEqual(emailsByMailbox.Kunden.map((r) => r.uid));
    });

    it('drops a page that a refresh overtook, and reads none while one runs', async () => {
      await open(450);
      let release;
      gate = { mailbox: 'Kunden', promise: new Promise((r) => { release = r; }) };
      const page = loadMoreSubtree();
      await vi.waitFor(() => expect(limits.at(-1)).toEqual(['Kunden', 2, 200]));
      const again = refresh();
      await vi.waitFor(() => expect(limits.at(-1)).toEqual(['Kunden', 1, 200]));
      const asked = limits.length;
      await loadMoreSubtree();
      expect(limits).toHaveLength(asked);
      release();
      await Promise.all([page, again]);
      expect(held()).toHaveLength(200);
      expect(state).toMatchObject({ hasMoreEmails: true, loadingMore: false });
    });

    it('asks again for a page that could not be read', async () => {
      await open(450);
      failIn = new Set(['Kunden']);
      await loadMoreSubtree();
      expect(state).toMatchObject({ hasMoreEmails: true, loadingMore: false });
      expect(held()).toHaveLength(200);
      failIn = new Set();
      // Not at once: the list asks again as soon as a page ended.
      await loadMoreSubtree();
      expect(held()).toHaveLength(200);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
      await loadMoreSubtree();
      vi.restoreAllMocks();
      expect(held()).toHaveLength(400);
    });

    it('starts at 200 again once another folder was opened', async () => {
      await open(450);
      await loadMoreSubtree();
      await loadSubtree(ACCOUNT.id, 'Kunden/Sammelmappe');
      state = { ...state, activeMailbox: 'INBOX', mailboxScope: null, emails: [] };
      await refresh();
      expect(held()).toHaveLength(200);
    });

    it('leaves the folder opened while the branch was still read alone', async () => {
      let release;
      gate = { mailbox: 'Kunden', promise: new Promise((r) => { release = r; }) };
      emailsByMailbox.Kunden = upTo(3);
      const run = refresh();
      await vi.waitFor(() => expect(fetchCalls).toContain('Kunden'));
      state = { ...state, activeMailbox: 'INBOX', mailboxScope: null, emails: [minute(9)] };
      release();
      await run;
      expect(state.emails.map((e) => e.uid)).toEqual([9]);
    });
  });

  it('clears the scope when an ordinary folder is opened again', async () => {
    await loadSubtree(ACCOUNT.id, 'Kunden');
    expect(state.mailboxScope).not.toBe(null);

    await loadSubtree(ACCOUNT.id, 'INBOX');
    // INBOX has no children here — a leaf is an ordinary folder, not a branch.
    expect(state.mailboxScope).toBe(null);
  });
});

// ── The scope must not outlive the branch ──────────────────────────────────
// `unifiedInbox: false` and `mailboxScope: null` say the same thing: this list
// no longer spans mailboxes. Clearing one without the other leaves every row
// action resolving per-row in a list where activeMailbox is the whole truth.
describe('opening an ordinary folder', () => {
  it('clears the branch scope wherever activateAccount clears the unified flag', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(
      resolve(process.cwd(), 'src/services/workflows/activateAccount.js'), 'utf8');

    const lines = src.split('\n');
    const orphans = lines
      .map((l, i) => ({ l, i }))
      .filter(({ l }) => /unifiedInbox:\s*false/.test(l))
      .filter(({ i }) => !/mailboxScope:\s*null/.test(lines[i + 1] || ''))
      .map(({ i }) => `activateAccount.js:${i + 1}`);

    expect(orphans).toEqual([]);
  });

  it('clears it on the fallback that gives up and opens INBOX', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(
      resolve(process.cwd(), 'src/services/workflows/activateAccount.js'), 'utf8');

    expect(src).toContain("setState({ activeMailbox: 'INBOX', mailboxScope: null })");
  });
});


// ── One decision, one place ────────────────────────────────────────────────
// The sidebar decided branch-vs-plain inline, so every OTHER way of opening a
// folder — the remembered folder an account restores to — got the plain path
// and came back as the branch root alone.
describe('openFolder', () => {
  it('lists the branch when the folder has folders under it', async () => {
    await openFolder(ACCOUNT.id, 'Kunden');

    expect(state.loadSubtree).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden');
    expect(state.activateAccount).not.toHaveBeenCalled();
  });

  it('opens a leaf as the ordinary folder it is', async () => {
    await openFolder(ACCOUNT.id, 'Kunden/Company XY/Invoices');

    expect(state.activateAccount).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden/Company XY/Invoices');
    expect(state.loadSubtree).not.toHaveBeenCalled();
  });

  it('never makes INBOX a branch root, even with folders filed under it', async () => {
    state.mailboxes = [box('INBOX'), box('INBOX/Sub'), box('Public')];

    await openFolder(ACCOUNT.id, 'INBOX');

    expect(state.activateAccount).toHaveBeenCalledWith(ACCOUNT.id, 'INBOX');
    expect(state.loadSubtree).not.toHaveBeenCalled();
  });

  it('opens plainly when the folder list is not the one for this account', async () => {
    // A cold start has no list at all, and an account switch still holds the
    // OUTGOING account's — same folder names, different server. Neither can
    // decide, and neither is worth a fetch to find out.
    await openFolder('some-other-account', 'Kunden');

    expect(state.activateAccount).toHaveBeenCalledWith('some-other-account', 'Kunden');
    expect(state.loadSubtree).not.toHaveBeenCalled();
  });

  it('opens plainly when no folder list has arrived yet', async () => {
    state.mailboxes = [];

    await openFolder(ACCOUNT.id, 'Kunden');

    expect(state.activateAccount).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden');
    expect(state.loadSubtree).not.toHaveBeenCalled();
  });

  // A parent the server never LISTed (the tree draws it so its leaf stays
  // reachable) is not a folder: SELECTing it fails, and counting it as part of
  // its own branch turned one real child into a "branch" that loadSubtree then
  // reduced to a single path and never loaded.
  it('opens the one real folder under a parent the server never LISTed', async () => {
    state.mailboxes = [box('Kunden'), box('Kunden/Company XY/Project B/Invoices/erledigt')];

    await openFolder(ACCOUNT.id, 'Kunden/Company XY/Project B');

    expect(state.activateAccount).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden/Company XY/Project B/Invoices/erledigt');
    expect(state.loadSubtree).not.toHaveBeenCalled();
  });

  it('lists a branch under an unlisted parent once two real folders sit under it', async () => {
    state.mailboxes = [
      box('Kunden'),
      box('Kunden/Company XY/Project B/Invoices/erledigt'),
      box('Kunden/Company XY/Project B/Offers'),
    ];

    await openFolder(ACCOUNT.id, 'Kunden/Company XY/Project B');

    expect(state.loadSubtree).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden/Company XY/Project B');
    expect(state.activateAccount).not.toHaveBeenCalled();
  });

  it('opens the one real folder inside a \\Noselect container', async () => {
    await openFolder(ACCOUNT.id, 'Kunden/Sammelmappe');

    expect(state.activateAccount).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden/Sammelmappe/Real');
    expect(state.loadSubtree).not.toHaveBeenCalled();
  });
});
