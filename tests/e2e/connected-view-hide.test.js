/**
 * E2E: "hide view mail" keeps a message a saved view holds off its folder.
 *
 * One view, saved straight through the daemon, finds one Luke INBOX message by
 * its subject. With the hide on (a switch in the list's "Filters and view"
 * sheet), that row leaves INBOX and the header's total drops by one; off, both
 * come back. The daemon decides membership (`views.hidden_members`) and the app
 * only filters by the key set it hands back, so this is the one place the whole
 * chain runs end to end.
 *
 * The starter views are deleted: `hidden_members` is the union of every saved
 * view, and Needs reply or Attachments can hold other INBOX mail, which would
 * move the count by more than the one message this view finds. The view is
 * saved before they go, so no list the window loads in between holds none.
 *
 * The message is archived first: a view finds what the search index holds, and
 * the index is built from the vault, so a message only the server has is in no
 * view (and so is never hidden).
 */
import { waitForApp, waitForEmails, switchToFolder } from './helpers.js';
import { applyFilters, clickInSheet, openFilters } from './listTools.js';
import { clearSelection, listRows, toggleRows, showRow, freshSubjects } from './listRows.js';
import { clickSelectionAction } from './selectionBar.js';

const LUKE = 'luke@mock.test';
const VIEW_ID = 'e2e-view-hide';
const FULL = /^([\d,]+) emails$/;
const LOADED = /^[\d,]+ emails · [\d,]+ of ([\d,]+) loaded$/;
const PARTIAL = /^([\d,]+) of ([\d,]+) emails$/;

const num = (s) => parseInt(s.replace(/,/g, ''), 10);

describe('Hide view mail', function () {
  this.timeout(300_000);
  let subject = null;

  const rpc = (method, params) => browser.executeAsync((m, p, done) => {
    window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: m, params: p })
      .then((value) => done({ ok: true, value }), (error) => done({ ok: false, error: String(error?.message || error) }));
  }, method, params);



  /// Exact subject: "Luke message 3" is a substring of "Luke message 38".
  const exact = (s) => new RegExp(`${s}(?!\\d)`);

  /// What the list holds, not only what the virtualized window draws.
  const listed = () => browser.execute((source) => {
    const re = new RegExp(source);
    const inStore = (window.__MAIL_STORE__?.getState().sortedEmails || []).some((e) => re.test(e.subject || ''));
    const inDom = [...document.querySelectorAll('[data-testid="email-row"]')].some((row) => re.test(row.innerText || ''));
    return { inStore, inDom };
  }, exact(subject).source);

  /// The header's total: "N emails", M of "N emails · L of M loaded", or M of "N of M emails".
  const headerTotal = async () => {
    const text = await browser.execute(() =>
      document.querySelector('[data-testid="email-list-count"]')?.textContent?.trim() || '');
    const full = text.match(FULL);
    if (full) return num(full[1]);
    const loaded = text.match(LOADED);
    if (loaded) return num(loaded[1]);
    const partial = text.match(PARTIAL);
    return partial ? num(partial[2]) : null;
  };

  /// Whether the list says it is hiding: the "Filters and view" button carries it.
  const toggleState = () => browser.execute(() =>
    document.querySelector('.mail-list button[aria-label="Filters and view"]')?.getAttribute('data-hiding') ?? null);
  /// What the open sheet's "Hide from inbox" row says is hidden, or null while it is not offered.
  const hideRowValue = () => browser.execute(() =>
    [...document.querySelectorAll('dialog.desk-sheet[open] .desk-sheet-body button')]
      .find((row) => (row.textContent || '').trim().startsWith('Hide from inbox'))
      ?.querySelector('.desk-value')?.textContent.trim() ?? null);
  /// The sheet's page that holds the switch, the scopes and the picks.
  const openPicker = async () => {
    await openFilters();
    await clickInSheet('Hide from inbox');
  };
  const clickToggle = async () => {
    await openPicker();
    await clickInSheet('Hide view mail');
    await applyFilters();
  };
  const click = (testId) => browser.waitUntil(() => browser.execute((id) => {
    const button = document.querySelector(`dialog.desk-sheet[open] [data-testid="${id}"]`);
    if (!button || button.disabled) return false;
    button.click();
    return true;
  }, testId), { timeout: 5_000, interval: 100, timeoutMsg: `the picker never offered a usable "${testId}"` });
  /// Picking a view turns the hide on; the sheet's own button applies it.
  const pickViewToHide = async (id) => {
    await openPicker();
    await browser.waitUntil(() => browser.execute((viewId) =>
      !!document.querySelector(`[data-testid="hide-view-mail-pick"][data-view-id="${viewId}"]`), id),
    { timeout: 5_000, timeoutMsg: 'the picker never listed the view' });
    // Its count can still be the last known one, and a view that holds nothing cannot be picked.
    await browser.waitUntil(() => browser.execute((viewId) => {
      const pick = document.querySelector(`[data-testid="hide-view-mail-pick"][data-view-id="${viewId}"]`);
      if (!pick || pick.disabled) return false;
      pick.click();
      return true;
    }, id), { timeout: 15_000, interval: 200, timeoutMsg: 'the picker never let the view be picked' });
    await applyFilters();
  };
  const forgetPick = () => browser.execute(() =>
    window.__SETTINGS_STORE__?.setState({ hideViewMail: false, hideViewMailViews: null, hideViewMailByMailbox: {}, hideViewMailByAccount: {} }));
  /// Until the row is gone from INBOX. An index still building answers
  /// "unknown", which hides nothing, and nothing asks again until a count
  /// refresh: flip the switch to ask again.
  const waitHidden = async (why) => {
    let lastFlip = Date.now();
    await browser.waitUntil(async () => {
      const now = await listed();
      if (!now.inStore && !now.inDom) return true;
      if (Date.now() - lastFlip > 5_000) {
        await clickToggle();
        await browser.pause(200);
        await clickToggle();
        lastFlip = Date.now();
      }
      return false;
    }, { timeout: 90_000, interval: 500, timeoutMsg: why });
  };

  /// Until the row is back, in the store and drawn: applying the sheet can move the list.
  const waitShown = async (why) => {
    await browser.waitUntil(async () => (await listed()).inStore, { timeout: 30_000, interval: 300, timeoutMsg: why });
    await showRow(subject);
    expect((await listed()).inDom).toBe(true);
  };

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await forgetPick();
    await switchToFolder(LUKE, 'INBOX');

    // From the store: the list draws fewer rows than this. The pick
    // connected-view-query-groups archives: two-digit, never archived.
    const fresh = await freshSubjects(/^Luke message \d\d$/);
    expect(fresh.length).toBeGreaterThan(3);
    subject = fresh[fresh.length - 3];
    // Into the vault, so the index (and with it the view) can find it.
    await showRow(subject);
    expect(await toggleRows(subject)).toBe(1);
    expect(await clickSelectionAction('archive')).toBe(true);
    await browser.waitUntil(async () => (await listRows()).some((r) => r.subject === subject && r.state?.startsWith('archived')), {
      timeout: 60_000, interval: 300, timeoutMsg: `"${subject}" never became an archived row`,
    });
    // Leave nothing selected: the selection bar is not what this spec is about.
    await clearSelection();

    const lukeId = await browser.execute((email) =>
      (window.__MAIL_STORE__?.getState().accounts || []).find((a) => a.email === email)?.id || null, LUKE);
    expect(lukeId).toBeTruthy();

    // The first list seeds the starters, and a deleted starter stays deleted.
    const listedViews = await rpc('views.list', {});
    expect(listedViews.ok).toBe(true);
    // Saved before the starters go: a `loadViews` landing between a delete and
    // the save would leave the window with no view, and no hide on offer.
    // One phrase alone carries a trailing `||`, or it is read as AND words.
    const saved = await rpc('views.save', { view: {
      id: VIEW_ID, name: 'E2E hide', icon: 'mail', position: 0, builtin: null,
      def: { accounts: [lukeId], mailboxes: ['INBOX'], query: `${subject} ||` },
    } });
    expect(saved.ok).toBe(true);
    for (const view of listedViews.value || []) {
      if (view.id === VIEW_ID) continue;
      expect((await rpc('views.delete', { id: view.id })).ok).toBe(true);
    }
    const after = await rpc('views.list', {});
    expect((after.value || []).map((v) => v.id)).toEqual([VIEW_ID]);

    // The header's "-1" below means something only if the view finds exactly
    // this one message: a subject that is also part of another would hide two.
    // Asked until the index has the message: a ready index can still be on
    // its way to it. Every 2s, a foreground RPC parks the indexer ~400ms.
    let evaluated = null;
    await browser.waitUntil(async () => {
      evaluated = await rpc('views.evaluate', { viewId: VIEW_ID, accounts: [{ accountId: lukeId, address: LUKE }] });
      return evaluated.ok && evaluated.value?.available === true && evaluated.value.total >= 1;
    }, { timeout: 120_000, interval: 2000 }).catch(() => {
      throw new Error(`the hide view never found "${subject}": ${JSON.stringify(evaluated)}`);
    });
    expect(evaluated.value.total).toBe(1);
    expect((evaluated.value.rows || []).map((row) => row.subject)).toEqual([subject]);
  });

  after(async function () {
    await forgetPick().catch(() => {});
    await rpc('views.delete', { id: VIEW_ID }).catch(() => {});
  });

  it('keeps the message a view holds off INBOX while on, and gives it back when off', async function () {
    // The stale window store still lists the starters loaded at launch, so the
    // hide is offered; the daemon reads the views itself. Never picked, it is
    // off and names no view.
    await openFilters();
    await browser.waitUntil(async () => (await hideRowValue()) !== null,
      { timeout: 15_000, timeoutMsg: 'hiding view mail was never offered' });
    expect(await hideRowValue()).toBe('None');
    await applyFilters();
    expect(await toggleState()).toBe('false');

    // Anti-vacuity: the message is in the list, and the header has a total.
    await browser.waitUntil(async () => (await listed()).inStore, {
      timeout: 30_000, interval: 300, timeoutMsg: `"${subject}" was never in INBOX`,
    });
    await showRow(subject);
    expect((await listed()).inDom).toBe(true);
    let before = null;
    await browser.waitUntil(async () => (before = await headerTotal()) !== null, {
      timeout: 30_000, interval: 300, timeoutMsg: 'the INBOX header never showed a total',
    });

    await pickViewToHide(VIEW_ID);
    await browser.waitUntil(async () => (await toggleState()) === 'true',
      { timeout: 5_000, timeoutMsg: 'applying the pick did not turn the hide on' });

    await waitHidden(`"${subject}" stayed in INBOX with the toggle on`);
    expect(await toggleState()).toBe('true');
    await browser.waitUntil(async () => (await headerTotal()) === before - 1, {
      timeout: 15_000, interval: 300,
      timeoutMsg: `the header total should drop from ${before} to ${before - 1}`,
    });

    await clickToggle();
    await browser.waitUntil(async () => (await toggleState()) === 'false',
      { timeout: 5_000, timeoutMsg: 'the toggle did not turn off' });
    await waitShown(`"${subject}" did not come back with the toggle off`);
    await browser.waitUntil(async () => (await headerTotal()) === before, {
      timeout: 15_000, interval: 300,
      timeoutMsg: `the header total should be back at ${before}`,
    });
  });

  // Runs after the case above: the all-folders pick holds the view, the hide is off.
  it('a folder\'s own empty pick gives its mail back while the hide stays on, and the all-folders pick takes it again', async function () {
    // Start hidden, so the row coming back is the folder pick at work.
    await clickToggle();
    await browser.waitUntil(async () => (await toggleState()) === 'true',
      { timeout: 5_000, timeoutMsg: 'the toggle did not turn back on' });
    await waitHidden(`"${subject}" stayed in INBOX with the toggle on again`);

    await openPicker();
    // The scopes: All accounts, the account, Only <folder>.
    await click('hide-view-mail-scope-folder');
    // Starts on the all-folders pick: the view is picked, with nothing left to
    // select and something to clear.
    await browser.waitUntil(() => browser.execute((id) => {
      const scope = document.querySelector('[data-testid="hide-view-mail-scope-folder"]');
      const pick = document.querySelector(`[data-testid="hide-view-mail-pick"][data-view-id="${id}"]`);
      return /^Only /.test(scope?.textContent || '') && scope.getAttribute('aria-pressed') === 'true'
        && pick?.getAttribute('aria-pressed') === 'true'
        && document.querySelector('[data-testid="hide-view-mail-all"]')?.disabled === true
        && document.querySelector('[data-testid="hide-view-mail-clear"]')?.disabled === false;
    }, VIEW_ID), { timeout: 5_000, timeoutMsg: 'the folder scope did not start on the all-folders pick' });
    await click('hide-view-mail-clear');
    await applyFilters();
    const own = await browser.execute(() => window.__SETTINGS_STORE__?.getState().hideViewMailByMailbox);
    expect(Object.values(own || {}).map((boxes) => boxes.INBOX)).toEqual([[]]);
    await waitShown(`"${subject}" did not come back with INBOX's own empty pick`);
    expect(await toggleState()).toBe('true');

    await openPicker();
    await click('hide-view-mail-follow-default');
    await applyFilters();
    await waitHidden(`"${subject}" stayed in INBOX after it went back to the all-folders pick`);
    expect(await toggleState()).toBe('true');
  });

  // Runs after the case above: hidden through the all-accounts pick.
  it('counts the view\'s mail and the account it hides in; an account\'s own empty pick gives it back', async function () {
    await openPicker();
    // The daemon's numbers: this view holds exactly the one archived message.
    await browser.waitUntil(() => browser.execute((id) =>
      document.querySelector(`[data-testid="hide-view-mail-pick"][data-view-id="${id}"] [data-testid="hide-view-mail-pick-count"]`)?.textContent === '1 email', VIEW_ID),
    { timeout: 30_000, interval: 300, timeoutMsg: 'the picker never counted the view\'s one message' });
    const summary = await browser.execute(() => {
      const el = document.querySelector('[data-testid="hide-view-mail-summary"]');
      return el ? {
        text: el.querySelector('h3')?.textContent,
        accounts: [...el.querySelectorAll('.desk-hide-account')].map((row) => [...row.children].map((part) => part.textContent)),
      } : null;
    });
    expect(summary.text).toBe('Hides mail in 1 account');
    const lukeName = await browser.execute((email) => {
      const luke = window.__MAIL_STORE__.getState().accounts.find((a) => a.email === email);
      return window.__SETTINGS_STORE__.getState().displayNames?.[luke.id] || luke.name || email;
    }, LUKE);
    expect(summary.accounts).toEqual([[lukeName, '1 email']]);

    await click('hide-view-mail-scope-account');
    await click('hide-view-mail-clear');
    await applyFilters();
    const own = await browser.execute(() => window.__SETTINGS_STORE__?.getState().hideViewMailByAccount);
    expect(Object.values(own || {})).toEqual([[]]);
    await waitShown(`"${subject}" did not come back with the account's own empty pick`);

    await openPicker();
    await click('hide-view-mail-follow-default');
    await applyFilters();
    await waitHidden(`"${subject}" stayed in INBOX after the account went back to the all-accounts pick`);
  });
});
