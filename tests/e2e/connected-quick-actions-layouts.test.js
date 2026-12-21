/**
 * E2E: which quick-action layout each surface actually shows.
 *
 * The report: Settings > Quick actions > Email reader said "All views, Inline",
 * yet the reader of that INBOX showed only a "..." trigger. "Use everywhere" on
 * the Message rows tab with Scope = Current view had copied the rows' radial
 * layout into a Current-view override for the reader, and Settings always
 * opened on All views, so the override that governed the view was never shown
 * and every All-views edit looked ignored.
 *
 * Covers that path through the real Settings UI, the precedence rules
 * (Current view beats All views, linked vs separate style, reset to the
 * all-view defaults) and every surface x layout x scope combination.
 *
 * Assertions are on the main window's DOM only: the Settings preview renders
 * the same `.quick-actions` markup and must never answer for the real surface.
 * Sample rows and bars (Settings, onboarding) sit inside a
 * `[data-quick-actions-preview]` marker and are skipped the same way.
 */
import { waitForApp, waitForEmails, reloadApp, switchToFolder, openSettings, closeSettings, clickSettingsNav } from './helpers.js';
import { assertReaderActions } from './readerActions.js';

const LUKE = 'luke@mock.test';
const SURFACES = ['row', 'selection', 'reader'];
const MODES = ['inline', 'menu', 'radial', 'favorite-menu'];
const SURFACE_TAB = { row: 'Message rows', selection: 'Selection bar', reader: 'Email reader' };
const LAYOUT_LABEL = { inline: 'Inline', menu: 'Menu', radial: 'Radial', 'favorite-menu': 'Favorite plus menu' };

describe('Quick action layouts', function () {
  this.timeout(600_000);
  let scopeKey = null;

  const resetQuickActions = () => browser.execute(() => window.__SETTINGS_STORE__.getState().resetQuickActions());
  const quickActions = () => browser.execute(() => window.__SETTINGS_STORE__.getState().quickActions);

  /** The surface as the main window renders it; never the Settings preview. */
  const surfaceState = (surface) => browser.execute((wanted) => {
    const outside = (el) => !el.closest('[data-testid="settings-page"], [data-quick-actions-preview]');
    // A row mounts its quick actions once hovered: hover the first, and a
    // caller's next poll finds them.
    if (wanted === 'row') [...document.querySelectorAll('[data-testid="email-row"]')].find(outside)?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    const selector = wanted === 'reader' ? '.email-action-bar .quick-actions[data-surface="reader"]'
      : wanted === 'selection' ? '[data-testid="selection-action-bar"] .quick-actions[data-surface="selection"]'
        : '.quick-actions[data-surface="row"]';
    const root = [...document.querySelectorAll(selector)].find(outside);
    if (!root) return null;
    const trigger = root.querySelector('.quick-actions-trigger');
    return {
      layout: root.dataset.layout,
      actions: [...root.querySelectorAll('[data-quick-action]')].map((b) => b.dataset.quickAction),
      trigger: !!trigger,
      triggerText: (trigger?.querySelector('span')?.textContent || '').trim(),
    };
  }, surface);

  const waitForLayout = (surface, mode) => browser.waitUntil(
    async () => (await surfaceState(surface))?.layout === mode,
    { timeout: 10_000, interval: 200, timeoutMsg: `${surface} never showed the ${mode} layout` },
  ).catch(async (error) => {
    throw new Error(`${error.message}: ${JSON.stringify(await surfaceState(surface))}`);
  });

  /** The trigger opens the wheel itself, not a list, and the wheel closes again. */
  async function expectRadialOpens(surface) {
    const opened = await browser.execute((wanted) => {
      const selector = wanted === 'reader' ? '.email-action-bar .quick-actions[data-surface="reader"]'
        : wanted === 'selection' ? '[data-testid="selection-action-bar"] .quick-actions[data-surface="selection"]'
          : '.quick-actions[data-surface="row"]';
      const root = [...document.querySelectorAll(selector)].find((el) => !el.closest('[data-testid="settings-page"], [data-quick-actions-preview]'));
      const trigger = root?.querySelector('.quick-actions-trigger');
      if (!trigger) return false;
      trigger.click();
      return true;
    }, surface);
    expect(opened).toBe(true);
    const wheel = (wanted) => browser.execute((s) =>
      !!document.querySelector(`.quick-actions-radial [data-surface="${s}"][aria-label]`), wanted);
    await browser.waitUntil(() => wheel(surface), { timeout: 5_000, interval: 100, timeoutMsg: `${surface} radial trigger did not open the wheel` });
    await browser.execute(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await browser.waitUntil(async () => !(await wheel(surface)), { timeout: 5_000, interval: 100, timeoutMsg: `${surface} wheel did not close` });
  }

  async function expectLayout(surface, mode) {
    await waitForLayout(surface, mode);
    const state = await surfaceState(surface);
    if (mode === 'inline') {
      expect(state.actions.length).toBeGreaterThan(0);
      if (surface === 'reader') {
        expect(state.actions).toContain('reply');
        expect(state.actions).toContain('forward');
      }
      if (surface === 'row') expect(state.trigger).toBe(false);
    } else if (mode === 'menu') {
      expect(state.actions).toEqual([]);
      expect(state.trigger).toBe(true);
      expect(state.triggerText.length).toBeGreaterThan(0);
    } else if (mode === 'favorite-menu') {
      expect(state.actions.length).toBe(1);
      if (surface === 'reader') expect(state.actions).toEqual(['reply']);
      expect(state.trigger).toBe(true);
    } else {
      expect(state.actions).toEqual([]);
      expect(state.trigger).toBe(true);
      expect(state.triggerText).toBe('');
      await expectRadialOpens(surface);
    }
  }

  // ── selection ─────────────────────────────────────────────────────────────
  // The list's own checkboxes and bar, never a sample's.
  const toggleFirstRow = () => browser.execute(() => {
    const row = [...document.querySelectorAll('[data-testid="email-row"]')]
      .find((el) => !el.closest('[data-quick-actions-preview]'));
    row?.click();
    return !!row;
  });
  const rowChecked = () => browser.execute(() => window.__MAIL_STORE__.getState().selectedEmailIds.size > 0);
  const selectionShown = () => browser.execute(() => [...document.querySelectorAll('[data-testid="selection-action-bar"]')]
    .some((el) => !el.closest('[data-quick-actions-preview]')));
  async function selectRow() {
    if (await rowChecked()) return;
    // In selection mode a row's click picks it.
    expect(await browser.execute(() => {
      const button = document.querySelector('.desk-list-tools button[aria-label="Select messages"]');
      button?.click();
      return !!button;
    })).toBe(true);
    await browser.pause(300);
    expect(await toggleFirstRow()).toBe(true);
    await browser.waitUntil(selectionShown, { timeout: 10_000, interval: 200, timeoutMsg: 'selecting a row showed no selection bar' });
  }
  async function clearSelection() {
    if (!(await rowChecked())) return;
    await browser.execute(() => [...document.querySelectorAll('[data-testid="selection-action-bar"] button[aria-label="Clear selection"]')]
      .find((el) => !el.closest('[data-quick-actions-preview]'))?.click());
    await browser.waitUntil(async () => !(await rowChecked()),
      { timeout: 10_000, interval: 200, timeoutMsg: 'the row stayed selected' });
  }

  // ── Settings UI ──────────────────────────────────────────────────────────
  async function openQuickActions(surface) {
    await openSettings();
    await browser.pause(300);
    expect(await clickSettingsNav('Appearance')).toBe(true);
    expect(await clickSettingsNav('Quick actions')).toBe(true);
    expect(await clickSettingsNav(SURFACE_TAB[surface])).toBe(true);
  }
  const checkedIn = (group) => browser.execute((name) => {
    const root = document.querySelector('[data-testid="settings-page"][role="dialog"]');
    const radiogroup = root && [...root.querySelectorAll('[role="radiogroup"]')].find((g) => g.getAttribute('aria-label') === name);
    // React Aria draws a choice as a toggle button or as a label over its radio.
    return radiogroup?.querySelector('[role="radio"][aria-checked="true"], label[data-selected]')?.textContent.trim() || null;
  }, group);
  async function pick(group, label) {
    const clicked = await browser.execute((name, wanted) => {
      const root = document.querySelector('[data-testid="settings-page"][role="dialog"]');
      const radiogroup = root && [...root.querySelectorAll('[role="radiogroup"]')].find((g) => g.getAttribute('aria-label') === name);
      const radio = radiogroup && [...radiogroup.querySelectorAll('[role="radio"], label')].find((r) => r.textContent.trim() === wanted);
      if (!radio || radio.disabled) return false;
      radio.click();
      return true;
    }, group, label);
    expect(clicked).toBe(true);
    await browser.waitUntil(async () => (await checkedIn(group)) === label,
      { timeout: 5_000, interval: 100, timeoutMsg: `${group} never showed ${label}` });
  }
  async function clickSettingsButton(label) {
    const clicked = await browser.execute((wanted) => {
      const root = document.querySelector('[data-testid="settings-page"][role="dialog"]');
      const button = root && [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === wanted && b.offsetHeight > 0);
      if (!button) return false;
      button.click();
      return true;
    }, label);
    expect(clicked).toBe(true);
  }
  const settingsHasButton = (label) => browser.execute((wanted) => {
    const root = document.querySelector('[data-testid="settings-page"][role="dialog"]');
    return !!root && [...root.querySelectorAll('button')].some((b) => b.textContent.trim() === wanted && b.offsetHeight > 0);
  }, label);

  /** "Same look on rows, selection bar and reader": the switch that links the style across surfaces. */
  async function setSameLook(on) {
    const flipped = await browser.execute((wanted) => {
      const root = document.querySelector('[data-testid="settings-page"][role="dialog"]');
      const toggle = root && [...root.querySelectorAll('[role="switch"]')]
        .find((el) => el.getAttribute('aria-label') === 'Same look on rows, selection bar and reader');
      if (!toggle) return false;
      if ((toggle.checked ?? toggle.getAttribute('aria-checked') === 'true') !== wanted) toggle.click();
      return true;
    }, on);
    expect(flipped).toBe(true);
  }

  /** The user's setup: rows tab, Current view, style "Use everywhere". */
  async function linkCurrentViewFromRows() {
    await openQuickActions('row');
    await pick('Scope', 'Current view');
    await setSameLook(true);
    await browser.waitUntil(async () => {
      const keys = Object.keys((await quickActions()).overrides);
      return keys.length === 1 && keys[0] === scopeKey;
    }, { timeout: 5_000, interval: 100, timeoutMsg: 'Use everywhere did not write this view\'s override' });
  }

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await switchToFolder(LUKE, 'INBOX');
    await resetQuickActions();
    // The wheel only renders as a wheel in a window of at least 420 x 430.
    const size = await browser.execute(() => [window.innerWidth, window.innerHeight]);
    expect(size[0] >= 420 && size[1] >= 430).toBe(true);

    const opened = await browser.execute(() => {
      const row = [...document.querySelectorAll('[data-testid="email-row"]')]
        .find((el) => !el.closest('[data-quick-actions-preview]'));
      if (!row) return false;
      row.click();
      return true;
    });
    expect(opened).toBe(true);
    await waitForLayout('reader', 'inline');

    // The view's real scope key, made by the app: a Current-view layout on
    // the reader tab (a view stores only what differs), read back, then
    // cleared again.
    await openQuickActions('reader');
    await pick('Scope', 'Current view');
    await pick('Layout', 'Menu');
    await browser.waitUntil(async () => Object.keys((await quickActions()).overrides).length === 1,
      { timeout: 5_000, interval: 100, timeoutMsg: 'a Current-view layout wrote no override' });
    [scopeKey] = Object.keys((await quickActions()).overrides);
    await closeSettings();
    await resetQuickActions();
  });

  afterEach(async function () {
    await closeSettings().catch(() => {});
    await clearSelection().catch(() => {});
    await resetQuickActions();
  });

  after(async function () {
    await closeSettings().catch(() => {});
    await resetQuickActions();
  });

  it('shows the scope that governs this view, and its layout change reaches the reader', async function () {
    await linkCurrentViewFromRows();
    await clickSettingsNav(SURFACE_TAB.reader);
    // The reader is governed by the override "Use everywhere" just wrote.
    expect(await checkedIn('Scope')).toBe('Current view');
    expect(await checkedIn('Layout')).toBe('Radial');
    await pick('Layout', 'Inline');
    await closeSettings();
    await expectLayout('reader', 'inline');

    // Inline is what All views says, so the view keeps no reader override of
    // its own and Settings opens on All views.
    expect((await quickActions()).overrides[scopeKey]?.reader).toBeUndefined();
    await openQuickActions('reader');
    expect(await checkedIn('Scope')).toBe('All views');
    expect(await checkedIn('Layout')).toBe('Inline');
  });

  it('a Current-view override beats an All-views layout', async function () {
    await linkCurrentViewFromRows();
    await clickSettingsNav(SURFACE_TAB.reader);
    await pick('Scope', 'All views');
    await pick('Layout', 'Menu');
    await closeSettings();
    expect((await quickActions()).defaults.reader.mode).toBe('menu');
    await expectLayout('reader', 'radial');
  });

  it('"Use everywhere" carries a layout to the other surfaces of the view, "Set separately" does not', async function () {
    await linkCurrentViewFromRows();
    await pick('Layout', 'Menu');
    let scoped = (await quickActions()).overrides[scopeKey];
    expect(SURFACES.map((s) => scoped[s].mode)).toEqual(['menu', 'menu', 'menu']);
    await closeSettings();
    await expectLayout('row', 'menu');
    await expectLayout('reader', 'menu');

    await openQuickActions('row');
    expect(await checkedIn('Scope')).toBe('Current view');
    await setSameLook(false);
    await pick('Layout', 'Favorite plus menu');
    scoped = (await quickActions()).overrides[scopeKey];
    expect(SURFACES.map((s) => scoped[s].mode)).toEqual(['favorite-menu', 'menu', 'menu']);
    await closeSettings();
    await expectLayout('row', 'favorite-menu');
    await expectLayout('reader', 'menu');
  });

  it('"Use All views" returns the view to the All-views layout', async function () {
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setQuickActionStyle('reader', null, { mode: 'menu' }));
    await linkCurrentViewFromRows();
    await closeSettings();
    await expectLayout('reader', 'radial');

    await openQuickActions('reader');
    expect(await checkedIn('Scope')).toBe('Current view');
    await clickSettingsButton('Use All views');
    await browser.waitUntil(async () => !(await quickActions()).overrides[scopeKey]?.reader,
      { timeout: 5_000, interval: 100, timeoutMsg: 'the reader kept its Current-view override' });
    // Still on this view's scope, which no longer differs from All views.
    expect(await checkedIn('Scope')).toBe('Current view');
    expect(await settingsHasButton('Use All views')).toBe(false);
    await closeSettings();
    await expectLayout('reader', 'menu');
  });

  for (const surface of SURFACES) {
    for (const mode of MODES) {
      for (const scoped of [false, true]) {
        it(`${surface} x ${mode} x ${scoped ? 'Current view' : 'All views'}`, async function () {
          if (scoped) {
            // All views says something else, so only the override can pass.
            const other = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
            await browser.execute((s, m) => window.__SETTINGS_STORE__.getState().setQuickActionStyle(s, null, { mode: m }), surface, other);
            // The scope as the app keyed it; the round trip below proves no
            // other key was made.
            const [kind, accountId, mailbox, view, viewMode] = JSON.parse(scopeKey);
            await browser.execute((s, scope, m) => window.__SETTINGS_STORE__.getState().setQuickActionStyle(s, scope, { mode: m }),
              surface, { kind, accountId, mailbox, view, viewMode }, mode);
            expect(Object.keys((await quickActions()).overrides)).toEqual([scopeKey]);
          } else {
            await browser.execute((s, m) => window.__SETTINGS_STORE__.getState().setQuickActionStyle(s, null, { mode: m }), surface, mode);
          }
          if (surface === 'selection') await selectRow();
          await expectLayout(surface, mode);
        });
      }
    }
  }

  it('the reader keeps its actions in every color style and overflows into the sheet', async function () {
    await assertReaderActions(browser);
  });

  it('spacers and dividers are added in Settings, more than one of each', async function () {
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setQuickActionSurface('reader', null, {
      mode: 'inline', palette: 'semantic', favoriteId: null, entries: ['reply', 'star', 'source'].map((id) => ({ id, action: id })),
    }));
    await openQuickActions('reader');
    const inSettings = (fn, arg) => browser.execute(fn, arg);
    const add = async (action) => {
      await inSettings(() => document.querySelector('[data-testid="settings-page"] .quick-actions-add-button')?.click());
      await browser.waitUntil(() => inSettings((wanted) => {
        const item = document.querySelector(`[data-testid="settings-page"] .quick-actions-picker-item[data-action="${wanted}"]`);
        if (!item || item.disabled) return false;
        item.click();
        return true;
      }, action), { timeout: 5_000, interval: 100, timeoutMsg: `Settings offers no ${action}` });
    };
    for (const action of ['divider', 'spacer', 'divider', 'spacer']) await add(action);
    const saved = async () => (await quickActions()).defaults.reader.entries.map((item) => item.id);
    await browser.waitUntil(async () => (await saved()).length === 7, { timeout: 5_000, interval: 100, timeoutMsg: 'the marks were not saved' });
    expect(await saved()).toEqual(['reply', 'star', 'source', 'divider:1', 'spacer:1', 'divider:2', 'spacer:2']);
    // Each is a chip of its own: removing one leaves its twin.
    await inSettings(() => document.querySelector('[data-testid="settings-page"] [data-entry="divider:1"] .quick-actions-remove')?.click());
    await browser.waitUntil(async () => !(await saved()).includes('divider:1'), { timeout: 5_000, interval: 100, timeoutMsg: 'the divider stayed' });
    expect(await saved()).toEqual(['reply', 'star', 'source', 'spacer:1', 'divider:2', 'spacer:2']);
    await closeSettings();
    await waitForLayout('reader', 'inline');
    const drawn = await browser.execute(() => [...document.querySelectorAll('.email-action-bar')]
      .find((el) => el.offsetHeight > 0 && !el.closest('[data-testid="settings-page"], [data-quick-actions-preview]'))
      ?.querySelectorAll('[data-quick-action-mark]').length);
    expect(drawn).toBe(3);
  });

  // The star shows the message's state, like the one beside the sender:
  // starred, the row's Unstar and the reader's Star are drawn filled; not
  // starred, the row's Star and the reader's Star are outlines. Filled and
  // outline stars share their paths; only the svg's fill tells them apart.
  it('a starred message shows the filled star, an unstarred one the outline', async function () {
    // The first row and the message it opens. The reader's Star toggles both.
    const starState = () => browser.execute(() => {
      const real = (el) => !el.closest('[data-testid="settings-page"], [data-quick-actions-preview]');
      const row = [...document.querySelectorAll('[data-testid="email-row"]')].find(real);
      row?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const fill = (root, action) => root?.querySelector(`[data-quick-action="${action}"] svg`)?.getAttribute('fill') ?? null;
      // The mail row's own: a lesson's row above it has quick actions too.
      const rowActions = row?.querySelector('.quick-actions[data-surface="row"]');
      return {
        rowStar: fill(rowActions, 'star'),
        rowUnstar: fill(rowActions, 'unstar'),
        readerStar: fill([...document.querySelectorAll('.email-action-bar')].find(real), 'star'),
      };
    });
    const clickStar = () => browser.execute(() => {
      const star = [...document.querySelectorAll('.email-action-bar [data-quick-action="star"]')]
        .find((el) => !el.closest('[data-testid="settings-page"], [data-quick-actions-preview]'));
      star?.click();
      return !!star;
    });
    const waitForStar = (want, why) => browser.waitUntil(async () => {
      const state = await starState();
      return Object.entries(want).every(([key, value]) => state[key] === value);
    }, { timeout: 10_000, interval: 200, timeoutMsg: why }).catch(async (error) => {
      const rows = await browser.execute(() => [...document.querySelectorAll('[data-testid="email-row"]')].slice(0, 3)
        .map((row) => [row.innerText.slice(0, 60), !!row.closest('[data-testid="settings-page"], [data-quick-actions-preview]'), row.querySelector('.quick-actions')?.outerHTML.slice(0, 200)]));
      throw new Error(`${error.message}: ${JSON.stringify([await starState(), rows])}`);
    });

    // Star alone in the bar, so no width hides it; both directions on the row. The selection tests
    // leave the list picking rows, and a row being picked shows no actions.
    await browser.execute(() => {
      document.querySelector('.desk-edit-bar > button:last-child')?.click(); // Done
      const { setQuickActionSurface } = window.__SETTINGS_STORE__.getState();
      const own = (ids) => ({ mode: 'inline', palette: 'semantic', favoriteId: null, entries: ids.map((id) => ({ id, action: id })) });
      setQuickActionSurface('row', null, own(['star', 'unstar']));
      setQuickActionSurface('reader', null, own(['star']));
    });
    await waitForLayout('reader', 'inline');
    if ((await starState()).readerStar === 'currentColor') {
      expect(await clickStar()).toBe(true);
      await waitForStar({ readerStar: 'none' }, 'the first message never lost its star');
    }
    try {
      await waitForStar({ rowStar: 'none', rowUnstar: null, readerStar: 'none' },
        'an unstarred message did not show outline stars');
      expect(await clickStar()).toBe(true);
      // The row is a conversation: with one message starred it offers both, so Star stays too.
      await waitForStar({ rowUnstar: 'currentColor', readerStar: 'currentColor' },
        'a starred message did not show filled stars');
    } finally {
      if ((await starState()).readerStar === 'currentColor') {
        await clickStar();
        await waitForStar({ readerStar: 'none' }, 'the message kept the star this test gave it').catch(() => {});
      }
    }
  });

  // Last: the reload closes the open message.
  it('keeps spacers and dividers after a reload', async function () {
    const ids = ['reply', 'divider:1', 'star', 'divider:2', 'spacer:1', 'source'];
    await browser.execute((entries) => window.__SETTINGS_STORE__.getState().setQuickActionSurface('reader', null, {
      mode: 'inline', palette: 'semantic', favoriteId: null, entries: entries.map((id) => ({ id, action: id.split(':')[0] })),
    }), ids);
    await browser.pause(1_500);
    await reloadApp();
    await waitForEmails();
    expect((await quickActions()).defaults.reader.entries.map((item) => item.id)).toEqual(ids);
    await resetQuickActions();
  });
});
