import assert from 'node:assert/strict';

const DEFAULTS = ['reply', 'replyAll', 'forward', 'archive', 'delete', 'move', 'toggleRead', 'star', 'export', 'open', 'source', 'theme', 'keep'];
const OWN = ['source', 'star', 'forward', 'export'];
const entry = (id, extra) => ({ id, action: id.split(':')[0], ...extra });

// One check for the reader's actions on every platform: `browser.execute(fn, ...args)` runs in the
// page, which holds __SETTINGS_STORE__ and a message open in the reader. The action set and order
// belong to the person, the color style only colors them, More appears only when they do not fit.
// `roomy: false` for a pane too narrow for four labelled actions.
export async function assertReaderActions(browser, { shot = async () => {}, roomy = true } = {}) {
  // A colour is read as it will be, not midway: a window behind another one holds its transitions.
  await browser.execute(() => {
    const still = document.head.appendChild(document.createElement('style'));
    still.textContent = '.quick-actions *, .desk-sheet * { transition: none !important; }';
  });
  const set = (config) => browser.execute((next) => {
    window.__SETTINGS_STORE__.getState().setQuickActionSurface('reader', null, next);
  }, { mode: 'inline', palette: 'neutral', favoriteId: null, ...config });

  const read = () => browser.execute(() => {
    const real = (el) => el.offsetHeight > 0 && !el.closest('[data-testid="settings-page"], [data-quick-actions-preview]');
    const bar = [...document.querySelectorAll('.email-action-bar')].find(real);
    if (!bar) return null;
    const probe = document.body.appendChild(document.createElement('span'));
    probe.style.setProperty('transition', 'none', 'important');
    const colorOf = (value) => { probe.style.color = value; return getComputedStyle(probe).color; };
    const action = (el) => {
      const id = el.dataset.quickAction;
      return { id, color: getComputedStyle(el).color,
        semantic: colorOf(`var(--quick-action-${id.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)})`),
        width: el.getBoundingClientRect().width };
    };
    const inner = getComputedStyle(bar);
    const box = bar.getBoundingClientRect();
    const right = box.right - parseFloat(inner.paddingRight);
    const children = [...bar.querySelector('.quick-actions').children];
    const trigger = bar.querySelector('.quick-actions-trigger');
    const menu = document.querySelector('dialog.desk-sheet[open] [role="menu"][data-surface="reader"]');
    const state = {
      layout: children.filter((el) => el !== trigger).map((el) => el.dataset.quickAction || el.dataset.quickActionMark),
      bar: [...bar.querySelectorAll('[data-quick-action]')].map(action),
      more: !!trigger,
      free: right - children.at(-1)?.getBoundingClientRect().right,
      clipped: bar.scrollWidth - bar.clientWidth,
      sheet: menu && [...menu.querySelectorAll('.desk-group')].map((group) =>
        [...group.querySelectorAll('.desk-row[data-quick-action]')].map(action)),
    };
    probe.remove();
    return state;
  });

  const until = async (what, holds) => {
    let state;
    for (let i = 0; i < 40; i++) {
      state = await read();
      if (state && holds(state)) return state;
      await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
    throw new Error(`Reader actions: ${what}: ${JSON.stringify(state)}`);
  };
  const click = (selector) => browser.execute((wanted) => {
    [...document.querySelectorAll(wanted)].find((el) => el.offsetHeight > 0 && !el.closest('[data-quick-actions-preview]'))?.click();
  }, selector);
  const openSheet = async () => {
    await click('.email-action-bar .quick-actions-trigger');
    return until('More opened no sheet', (state) => state.sheet?.length);
  };
  const closeSheet = async () => {
    await click('dialog.desk-sheet[open] header button:last-of-type');
    await until('the sheet stayed open', (state) => !state.sheet);
  };

  const custom = (id, i) => entry(id, { color: `#${(0x203040 + i * 0x0b0705).toString(16)}` });
  const rgb = (hex) => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
  const summary = {};
  for (const [name, ids] of [['default', DEFAULTS], ['own', OWN]]) {
    let expected;
    for (const palette of ['neutral', 'semantic', 'custom']) {
      const entries = palette === 'custom' ? ids.map(custom) : ids.map((id) => entry(id));
      await set({ palette, entries });
      const colored = ({ id, color, semantic }) => (palette === 'semantic' ? color === semantic
        : palette === 'custom' ? color === rgb(entries.find((item) => item.id === id).color)
          : color !== semantic || ['delete'].includes(id));
      const bar = await until(`${name} actions in ${palette} colors`, (state) => state.bar.length && state.bar.every(colored));
      assert.ok(bar.clipped <= 1, `${name}/${palette}: the bar is cut off ${JSON.stringify(bar)}`);
      let all = bar.bar;
      if (bar.more) {
        assert.ok(bar.free > -1 && bar.free < Math.max(...bar.bar.map((item) => item.width)) + 40,
          `${name}/${palette}: More beside room for another action ${JSON.stringify(bar)}`);
        await shot(`${name}-${palette}`);
        const rows = (await openSheet()).sheet.flat();
        assert.ok(rows.every(colored), `${name}/${palette}: sheet colors ${JSON.stringify(rows)}`);
        await shot(`${name}-${palette}-sheet`);
        await closeSheet();
        const listed = rows.map((item) => item.id);
        assert.ok(all.every((item) => listed.includes(item.id)), `${name}/${palette}: the sheet lacks what the bar shows ${JSON.stringify(rows)}`);
        all = rows;
      } else await shot(`${name}-${palette}`);
      const drawn = all.map((item) => item.id).sort();
      expected ??= { drawn, layout: bar.layout };
      assert.deepEqual({ drawn, layout: bar.layout }, expected, `${name}: ${palette} changed the actions`);
    }
    assert.deepEqual(expected.layout, ids.filter((id) => expected.layout.includes(id)), `${name}: order`);
    summary[name] = `${expected.layout.length}/${expected.drawn.length}`;
  }

  // Any number of spacers and dividers, where the person put them.
  const marked = ['forward', 'divider:1', 'star', 'divider:2', 'export', 'spacer:1', 'source'];
  if (roomy) {
    assert.equal(summary.own, '4/4', 'four actions fit');
    await set({ entries: marked.map((id) => entry(id)) });
    const bar = await until('spacers and dividers', (state) => state.layout.length === marked.length);
    assert.deepEqual(bar.layout, marked.map((id) => id.split(':')[0]));
    assert.equal(bar.more, false);
    assert.ok(Math.abs(bar.free) <= 1, `a spacer pushes what follows to the end ${JSON.stringify(bar)}`);
    await shot('marks');
  }
  await set({ mode: 'menu', palette: 'semantic', entries: marked.map((id) => entry(id)) });
  await until('the menu layout', (state) => state.more && !state.bar.length);
  const { sheet } = await openSheet();
  assert.deepEqual(sheet.map((group) => group.map((item) => item.id)), [['forward'], ['star'], ['export'], ['source']]);
  assert.ok(sheet.flat().every((item) => item.color === item.semantic));
  await shot('marks-sheet');
  await closeSheet();

  // A row does its action: the sheet closes, the star flips and back, the folder picker opens
  // over the page beside More.
  await set({ mode: 'menu', entries: ['star', 'move'].map((id) => entry(id)) });
  await until('the star and move menu', (state) => state.more && !state.bar.length);
  const pick = async (id) => {
    await openSheet();
    const label = await browser.execute((wanted) => {
      const row = document.querySelector(`dialog.desk-sheet[open] [data-quick-action="${wanted}"]`);
      const text = row.textContent.trim();
      row.click();
      return text;
    }, id);
    await until(`the sheet stayed open after ${id}`, (state) => !state.sheet);
    return label;
  };
  const starred = [];
  for (let i = 0; i < 3; i++) {
    starred.push(await pick('star'));
    await new Promise((resolve) => { setTimeout(resolve, 300); });
  }
  assert.notEqual(starred[0], starred[1], `Star did nothing ${starred}`);
  assert.equal(starred[0], starred[2], `Unstar did nothing ${starred}`);
  await pick('star');

  await pick('move');
  let picker;
  for (let i = 0; i < 40 && !picker?.hit; i++) {
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    picker = await browser.execute(() => {
      const option = document.querySelector('[data-testid="move-folder-option"]');
      if (!option) return { drawn: document.querySelector('[data-testid="move-to-folder-dropdown"]')?.textContent ?? 'no picker' };
      const box = option.getBoundingClientRect();
      // A sheet scrolls its folders: the window has to hold the sheet, not the whole list.
      const panel = (option.closest('dialog.desk-sheet') || option.closest('[data-testid="move-to-folder-dropdown"]')).getBoundingClientRect();
      const trigger = [...document.querySelectorAll('.email-action-bar .quick-actions-trigger')]
        .find((el) => el.offsetHeight > 0).getBoundingClientRect();
      const at = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { hit: option.contains(at), sheet: !!option.closest('dialog.desk-sheet[open]'), phone: document.documentElement.dataset.shell === 'mobile', top: panel.top, bottom: panel.bottom, left: panel.left, right: panel.right,
        trigger: { top: trigger.top, bottom: trigger.bottom, left: trigger.left }, width: innerWidth, height: innerHeight };
    });
  }
  assert.ok(picker?.hit, `Move opened no folder picker a pointer can reach ${JSON.stringify(picker)}`);
  assert.ok(picker.left >= 0 && picker.right <= picker.width && picker.top >= 0 && picker.bottom <= picker.height,
    `the folder picker leaves the window ${JSON.stringify(picker)}`);
  assert.equal(picker.sheet, picker.phone, 'the folder picker is a sheet on a phone only');
  if (!picker.phone) {
    assert.ok(picker.left <= picker.trigger.left + 8 && picker.right >= picker.trigger.left,
      `the folder picker is not beside More ${JSON.stringify(picker)}`);
  }
  await shot('move-picker');
  await browser.execute(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  await browser.execute(() => window.__SETTINGS_STORE__.getState().resetQuickActions());
  return summary;
}

// A Playwright page as that executor. A string runs outside the page's CSP.
export const pageExecutor = (page) => ({
  execute: (fn, ...args) => page.evaluate(`(${fn})(...${JSON.stringify(args)})`),
});

// Screenshots for a person to look at: MV_SHOTS names the folder.
export const pageShots = (page, prefix) => ({
  shot: async (name) => {
    if (!process.env.MV_SHOTS) return;
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${process.env.MV_SHOTS}/${prefix}-${name}.png` });
  },
});
