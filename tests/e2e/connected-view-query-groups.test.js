/**
 * E2E: a view's OR groups reach the daemon and change what it finds.
 *
 * Two archived Luke messages, A and B. Typed as `A && B` the view wants both
 * subjects in one message, which none has; the preview must name neither.
 * Then B is dragged by its word onto OR, which makes it a group of its own:
 * `A || B`, and the preview must name both. WebKit resolves the drop target
 * (`elementFromPoint`) and the daemon evaluates the saved notation.
 *
 * Also: a new view opens with an empty, focused name field, and a two-letter
 * `&&` word is found in the body. `of` is in every mock body ("Body of luke
 * message N") and in no subject or sender, so only the body match finds it.
 */
import { waitForApp, waitForEmails, switchToFolder, openSettings, closeSettings, clickSettingsNav } from './helpers.js';
import { clearSelection, listRows, toggleRows, showRow, freshSubjects } from './listRows.js';
import { clickSelectionAction } from './selectionBar.js';

const LUKE = 'luke@mock.test';

describe('View query OR groups', function () {
  this.timeout(300_000);
  let a = null;
  let b = null;
  let billing = null;



  async function archive(subject) {
    await showRow(subject);
    expect(await toggleRows(subject)).toBe(1);
    expect(await clickSelectionAction('archive')).toBe(true);
    await browser.waitUntil(async () => (await listRows()).some((r) => r.subject === subject && r.state?.startsWith('archived')), {
      timeout: 60_000, interval: 300, timeoutMsg: `"${subject}" never became an archived row`,
    });
    // The bar leaves the row picked, and the next archive would take it along.
    await clearSelection();
  }

  const previewSubjects = () => browser.execute(() => {
    const note = document.querySelector('[data-testid="view-preview-empty"], [data-testid="view-preview-rows"]');
    if (!note) return null;
    return [...document.querySelectorAll('[data-testid="view-preview-rows"] .view-preview-subject')].map((n) => n.textContent.trim());
  });

  const query = (text) => browser.execute((value) => {
    const input = document.querySelector('[data-testid="view-query"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }, text);

  /// A mouse press on OR. A bare `.click()` is what a screen reader sends, and
  /// that also picks OR up for a keyboard drag (React Aria's useDrag).
  const pressOr = () => browser.execute(() => {
    const button = document.querySelector('[data-testid="view-query-or"] button');
    const r = button.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const mouse = { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };
    button.dispatchEvent(new PointerEvent('pointerdown', { ...mouse, buttons: 1, pressure: 0.5 }));
    button.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 1 }));
    button.dispatchEvent(new PointerEvent('pointerup', mouse));
    button.dispatchEvent(new MouseEvent('mouseup', at));
    button.dispatchEvent(new MouseEvent('click', at));
  });

  /// A builder left with edits asks before another opens; these tests discard.
  const newView = async () => {
    await browser.execute(() => document.querySelector('[data-testid="views-new"]').click());
    await browser.pause(300);
    await browser.execute(() => document.querySelector('[data-testid="unsaved-discard"]')?.click());
  };

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await switchToFolder(LUKE, 'INBOX');
    // Two-digit subjects: "Luke message 1" is a substring of "Luke message 12".
    // From the store: the list draws fewer rows than this.
    const fresh = await freshSubjects(/^Luke message \d\d$/);
    expect(fresh.length).toBeGreaterThan(3);
    [a, b] = [fresh[fresh.length - 3], fresh[fresh.length - 4]];
    await archive(a);
    await archive(b);
    // Three starters fill a free plan, and the + would refuse a fourth.
    billing = await browser.execute(() => {
      const before = window.__SETTINGS_STORE__.getState().billingProfile;
      window.__SETTINGS_STORE__.setState({ billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active', clientAccessGranted: true } });
      return before ?? null;
    });
  });

  after(async function () {
    try { await closeSettings(); } catch { /* best effort */ }
    await browser.executeAsync((done) => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      invoke('daemon_rpc', { method: 'views.list', params: {} })
        .then((views) => Promise.all((views || []).filter((v) => !v.builtin)
          .map((v) => invoke('daemon_rpc', { method: 'views.delete', params: { id: v.id } }))))
        .then(() => done(), () => done());
    });
    await browser.execute((profile) => window.__SETTINGS_STORE__?.setState({ billingProfile: profile }), billing);
  });

  it('opens a new view with an empty focused name, and ORs dragged groups in the daemon', async function () {
    await openSettings();
    await browser.pause(400);
    await clickSettingsNav('Views');
    await browser.waitUntil(async () => browser.execute(() => {
      const button = document.querySelector('[data-testid="views-new"]');
      return !!button && !button.disabled;
    }), { timeout: 15_000, timeoutMsg: 'the + for a new view never became usable' });
    await newView();
    await browser.waitUntil(async () => browser.execute(() => !!document.querySelector('[data-testid="view-editor-form"]')),
      { timeout: 10_000, timeoutMsg: 'the view builder never opened' });

    const name = await browser.execute(() => {
      const input = document.querySelector('[data-testid="view-name"]');
      return { value: input.value, placeholder: input.placeholder, focused: document.activeElement === input };
    });
    expect(name.value).toBe('');
    expect(name.placeholder.length).toBeGreaterThan(0);
    expect(name.focused).toBe(true);

    await query(`${a} && ${b}`);
    // Anti-vacuity: the preview has answered for this query, and found neither.
    await browser.waitUntil(async () => {
      const subjects = await previewSubjects();
      return subjects !== null && !subjects.includes(a) && !subjects.includes(b);
    }, { timeout: 30_000, interval: 500, timeoutMsg: `"${a} && ${b}" should find neither message` });

    // tauri-wd's performActions dispatches MouseEvents only, so the pointer's
    // events are sent here; WebKit says what is under it. OR is dropped on B
    // first (A || B), B back on A (B && A), then B on the OR button.
    const carry = (from, to) => browser.execute((a, b) => {
      const find = (what) => (what === 'OR' ? document.querySelector('[data-testid="view-query-or"]')
        : [...document.querySelectorAll('.view-query-key')].find((n) => n.textContent.trim() === what));
      const start = find(a).querySelector('button');
      find(b).scrollIntoView({ block: 'center' });
      const middle = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
      const fire = (type, [x, y], buttons) => (document.elementFromPoint(x, y) || document.body).dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, pressure: 0.5, button: type === 'pointermove' ? -1 : 0, buttons, clientX: x, clientY: y,
      }));
      const p = middle(start);
      const q = middle(find(b));
      fire('pointerdown', p, 1);
      fire('pointermove', [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], 1);
      fire('pointermove', q, 1);
      fire('pointerup', q, 0);
    }, from, to);
    const words = () => browser.execute(() => [...document.querySelectorAll('[data-testid^="view-query-group-"]')]
      .map((g) => [...g.querySelectorAll('.view-query-key')].map((n) => n.textContent.trim())));
    await carry('OR', b);
    expect(await words()).toEqual([[a], [b]]);
    await carry(b, a);
    expect(await words()).toEqual([[b, a]]);
    await carry(b, 'OR');

    const groups = await browser.execute(() => [...document.querySelectorAll('[data-testid^="view-query-group-"]')]
      .map((g) => [...g.querySelectorAll('.view-query-key')].map((n) => n.textContent.trim())));
    expect(groups).toEqual([[a], [b]]);

    await browser.waitUntil(async () => {
      const subjects = await previewSubjects();
      return !!subjects && subjects.includes(a) && subjects.includes(b);
    }, { timeout: 60_000, interval: 500, timeoutMsg: `"${a} || ${b}" should find both messages` });

    await browser.execute(() => document.querySelector('[data-testid="view-editor-form"]').requestSubmit());
    // + stores a blank view first; Save then writes the query into it.
    const saved = await browser.waitUntil(async () => browser.executeAsync((done) => {
      window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: 'views.list', params: {} })
        .then((views) => done((views || []).find((v) => !v.builtin && v.def.query) || false), () => done(false));
    }), { timeout: 15_000, timeoutMsg: 'the new view was never stored with its query' });
    expect(saved.def.query).toBe(`${a} || ${b}`);
    expect(saved.name.length).toBeGreaterThan(0);
  });

  it('finds a two-letter && word in the body, not only the headers', async function () {
    if (!(await browser.execute(() => !!document.querySelector('[data-testid="views-new"]')))) {
      await openSettings();
      await browser.pause(400);
      await clickSettingsNav('Views');
    }
    await browser.waitUntil(async () => browser.execute(() => {
      const button = document.querySelector('[data-testid="views-new"]');
      return !!button && !button.disabled;
    }), { timeout: 15_000, timeoutMsg: 'the + for a new view never became usable' });
    await newView();
    await browser.waitUntil(async () => browser.execute(() => !!document.querySelector('[data-testid="view-editor-form"]')),
      { timeout: 10_000, timeoutMsg: 'the view builder never opened' });

    // Control: a two-letter word the body does not hold finds nothing.
    await query(`${a} && zq`);
    await browser.waitUntil(async () => {
      const subjects = await previewSubjects();
      return subjects !== null && !subjects.includes(a);
    }, { timeout: 30_000, interval: 500, timeoutMsg: `"${a} && zq" should find nothing` });

    await browser.execute(() => [...document.querySelectorAll('.view-query-key')]
      .find((n) => n.textContent.trim() === 'zq')?.querySelector('.view-query-key-remove')?.click());
    await query('of');
    const groups = await browser.execute(() => [...document.querySelectorAll('[data-testid^="view-query-group-"]')]
      .map((g) => [...g.querySelectorAll('.view-query-key')].map((n) => n.textContent.trim())));
    expect(groups).toEqual([[a, 'of']]);
    await browser.waitUntil(async () => (await previewSubjects())?.includes(a),
      { timeout: 30_000, interval: 500, timeoutMsg: `"${a} && of" should find ${a} by its body` });
  });

  // Clicking OR twice used to stack two empty groups, and an empty group had no
  // X: the only way out was to leave the editor.
  it('adds one empty OR group however often OR is clicked, and removes it again', async function () {
    if (!(await browser.execute(() => !!document.querySelector('[data-testid="views-new"]')))) {
      await openSettings();
      await browser.pause(400);
      await clickSettingsNav('Views');
    }
    await browser.waitUntil(async () => browser.execute(() => {
      const button = document.querySelector('[data-testid="views-new"]');
      return !!button && !button.disabled;
    }), { timeout: 15_000, timeoutMsg: 'the + for a new view never became usable' });
    const listViews = () => browser.executeAsync((done) => {
      window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: 'views.list', params: {} })
        .then((views) => done((views || []).filter((v) => !v.builtin)), () => done(null));
    });
    const before = (await listViews()).map((v) => v.id);
    await newView();
    await browser.waitUntil(async () => browser.execute(() => !!document.querySelector('[data-testid="view-editor-form"]')),
      { timeout: 10_000, timeoutMsg: 'the view builder never opened' });
    // The previous editor can still be unmounting: wait for a name field to set.
    await browser.waitUntil(() => browser.execute((value) => {
      const input = document.querySelector('[data-testid="view-name"]');
      if (!(input instanceof HTMLInputElement)) return false;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, 'E2E empty OR'), { timeout: 5_000, interval: 100, timeoutMsg: 'the view builder showed no name field' });
    await query(a);

    const groups = () => browser.execute(() => [...document.querySelectorAll('[data-testid^="view-query-group-"]')]
      .map((g) => ({
        words: [...g.querySelectorAll('.view-query-key')].map((n) => n.textContent.trim()),
        removable: !!g.querySelector('[data-testid^="view-query-remove-group-"]'),
      })));
    await pressOr();
    await pressOr();
    expect(await groups()).toEqual([{ words: [a], removable: false }, { words: [], removable: true }]);

    await browser.execute(() => document.querySelector('[data-testid="view-query-remove-group-1"]').click());
    await browser.waitUntil(async () => (await groups()).length === 1,
      { timeout: 5_000, interval: 100, timeoutMsg: 'the empty OR group was not removed' });
    expect(await groups()).toEqual([{ words: [a], removable: false }]);

    await browser.execute(() => document.querySelector('[data-testid="view-editor-form"]').requestSubmit());
    const saved = await browser.waitUntil(async () => {
      const views = await listViews();
      return (views || []).find((v) => !before.includes(v.id) && v.def.query) || false;
    }, { timeout: 15_000, timeoutMsg: 'the view was never stored with its query' });
    // One phrase alone is saved with a trailing `||`, or it would be read
    // back as separate AND words.
    expect(saved.def.query).toBe(`${a} ||`);
  });
});
