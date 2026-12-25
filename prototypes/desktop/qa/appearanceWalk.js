// Runs inside the demo page: chooses every option of the Appearance tab that is open and says what
// each one changed in the app behind Settings. The controls are read from the page, so a new
// setting is walked the day it is added. Self-contained: appearance.mjs hands it to the browser whole.
// `drawsSame`: per control, the pairs known to draw the same (appearance.mjs SAME). `native`: the
// controls the page draws nothing for.
export async function appearanceWalk({ phone = false, only = null, drawsSame = {}, native = [] } = {}) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const settings = () => document.querySelector('[data-testid="settings-content"]');
  const inApp = (selector) => [...document.querySelectorAll(selector)].filter((el) => !el.closest('.settings-window'));

  // Everything drawn outside Settings: place, colours, type and words, an open message's too.
  const drawn = () => {
    const out = [];
    const walk = (el) => {
      if (el.matches('.settings-window, script, style')) return;
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      if (style.display === 'none') return;
      const box = el.getBoundingClientRect();
      if (box.width && box.height && style.visibility !== 'hidden') {
        const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data.trim()).join('');
        out.push([el.tagName, ...[box.x, box.y, box.width, box.height].map(Math.round), style.color, style.backgroundColor,
          style.backgroundImage, style.borderColor, style.borderWidth, style.boxShadow, style.fontFamily, style.fontSize, style.fill, text].join('|'));
      }
      if (el.tagName === 'IFRAME' && el.contentDocument?.body) walk(el.contentDocument.body);
      for (const child of el.children) walk(child);
    };
    walk(document.body);
    return out.join('\n');
  };
  // How long nothing may change before the page counts as drawn.
  let quiet = 120;
  const settled = async () => {
    let last = drawn();
    for (let i = 0, still = 0; i < 25; i += 1) {
      await wait(120);
      const now = drawn();
      still = now === last ? still + 120 : 0;
      if (still >= quiet) return now;
      last = now;
    }
    return last;
  };

  const press = (el) => el.click();
  const row = (text) => inApp('[data-testid="email-row"]').find((el) => el.textContent.includes(text));
  const until = async (find, what) => {
    for (let i = 0; i < 60; i += 1) {
      const found = find();
      if (found) return found;
      await wait(100);
    }
    throw new Error(`${what} did not show`);
  };
  const byText = (text) => inApp('button, [role="button"], [role="option"], [role="treeitem"], a').find((el) => el.textContent.trim().startsWith(text));
  // What a scene does again after each choice: open the folders, or bring the pointer back onto the
  // first row (it reads the setting as the pointer enters).
  let nudge = null;
  const openFolders = () => {
    const fold = inApp('.sidebar-find-row [data-testid="fold-toggle"][aria-expanded="false"]')[0];
    if (fold) press(fold);
  };
  const point = () => {
    const el = inApp('[data-testid="email-row"] [data-testid="row-subject"]')[0];
    for (const type of ['mouseout', 'mouseover']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }));
  };

  // What a setting may need open to show itself: an account with its folders and a conversation,
  // a view with a signed message, every account's mail with the pointer on a row.
  // A phone has its sidebar in a drawer, over the list or the message.
  const go = async (name) => {
    if (phone && !byText(name)) await openDrawer();
    press(await until(() => byText(name), name));
    await wait(700);
  };
  const open = async (text) => {
    const message = await until(() => row(text), text);
    press(message.querySelector('[data-testid="row-subject"]') || message);
    await wait(700);
  };
  const openDrawer = async () => {
    press(await until(() => inApp('button[aria-label="Folders"]')[0], 'The folders button'));
    await wait(700);
  };
  const scenes = {
    ...(phone && {
      async viewDrawer() {
        await go('Travel plans');
        await openDrawer();
      },
      async accountDrawer() {
        await go('Prime Cut Studio');
        await openDrawer();
        nudge = openFolders;
        nudge();
      },
    }),
    async account() {
      await go('Prime Cut Studio');
      await open('Rack & Rind');
      nudge = openFolders;
      nudge();
      await wait(400);
    },
    async view() {
      await go('Travel plans');
      await open('train tickets');
    },
    async all() {
      await go('All Inboxes');
      await until(() => inApp('[data-testid="email-row"]')[0], 'A row');
      nudge = point;
    },
  };

  const options = (group) => [...group.querySelectorAll('[role="radio"], [aria-pressed], input[type="radio"]')];
  const isOn = (el) => el.checked === true || [el.getAttribute('aria-checked'), el.getAttribute('aria-pressed')].includes('true');
  const nameOf = (el) => (el.getAttribute('aria-label') || el.textContent || el.closest('label')?.textContent || el.value || '').trim().slice(0, 40);
  const labelOf = (el) => (el.getAttribute('aria-label') || document.getElementById(el.getAttribute('aria-labelledby'))?.textContent
    || el.closest('.setting-row')?.querySelector('.setting-row-copy > :first-child')?.textContent || el.dataset.testid || el.tagName).trim();
  const choices = (select) => [...select.options].filter((o) => o.value);
  // Each control as its choices: `choose(i)` makes one and returns whether the control shows it.
  const controls = () => {
    const root = settings();
    const groups = [...root.querySelectorAll('[role="radiogroup"], [role="group"], fieldset')]
      .filter((el) => options(el).length > 1 && !el.querySelector('[role="radiogroup"], [role="group"], fieldset'));
    const list = [];
    groups.forEach((group, g) => list.push({
      label: labelOf(group), names: options(group).map(nameOf), start: options(group).findIndex(isOn),
      choose: (i) => { const el = () => options([...settings().querySelectorAll('[role="radiogroup"], [role="group"], fieldset')]
        .filter((x) => options(x).length > 1 && !x.querySelector('[role="radiogroup"], [role="group"], fieldset'))[g])[i];
      el().click(); return () => isOn(el()); },
    }));
    [...root.querySelectorAll('select')].forEach((select, s) => list.push({
      label: labelOf(select), names: choices(select).map((o) => o.text), start: choices(select).findIndex((o) => o.selected),
      choose: (i) => {
        const el = () => settings().querySelectorAll('select')[s];
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el(), choices(el())[i].value);
        el().dispatchEvent(new Event('change', { bubbles: true }));
        return () => choices(el())[i].selected;
      },
    }));
    [...root.querySelectorAll('[role="switch"]')].forEach((toggle, s) => list.push({
      label: labelOf(toggle), names: ['off', 'on'], start: Number(isOn(toggle)),
      choose: (i) => {
        const el = () => settings().querySelectorAll('[role="switch"]')[s];
        if (isOn(el()) !== Boolean(i)) el().click();
        return () => isOn(el()) === Boolean(i);
      },
    }));
    return list;
  };

  // Only Grouped opens a conversation whole, which the sort order needs. With folders under the
  // accounts' list the arrow of a group row has a side to choose, and Pinned only and Smart differ.
  for (const option of ['Grouped', 'With accounts']) {
    const control = controls().find((c) => c.names.includes(option));
    control?.choose(control.names.indexOf(option));
  }

  // Everything on: a switch can reveal a choice (where the download progress sits).
  controls().filter((c) => c.names.join() === 'off,on').forEach((c) => c.choose(1));
  await wait(400);

  const results = [];
  const named = (result, [a, b]) => `${result.options[a]} = ${result.options[b]}`;
  const unexplained = (result) => (native.includes(result.label) ? []
    : (result.same ?? []).filter((pair) => !drawsSame[result.label]?.includes(named(result, pair))));
  // Makes a choice and gives it time to show: an app icon is stored once the system took it.
  const pick = async (control, i) => {
    const shown = control.choose(i);
    for (let n = 0; n < 100 && !shown(); n += 1) await wait(50);
    return shown;
  };
  const walkScene = async (scene, again) => {
    nudge = null;
    await scenes[scene]();
    const list = controls();
    for (let c = 0; c < list.length; c += 1) {
      const control = list[c];
      if (only && !control.label.includes(only)) continue;
      const result = results[c] ||= { label: control.label, options: control.names, same: null, stuck: [] };
      const pairs = (again ? unexplained(result) : result.same) ?? control.names.flatMap((_, a) => control.names.map((__, b) => [a, b]).filter(([x, y]) => x < y));
      if (!pairs.length) continue;
      // Twice round: only what an option draws both times counts, so a clock, a toast or a late
      // count never passes for the setting's work.
      const looks = {};
      const ids = [...new Set(pairs.flat())];
      for (const i of [...ids, ...ids]) {
        const shown = await pick(control, i);
        if (nudge) { await wait(120); nudge(); }
        (looks[i] ||= []).push(new Set((await settled()).split('\n')));
        if (!shown() && !result.stuck.includes(control.names[i])) result.stuck.push(control.names[i]);
      }
      const own = (a, b) => [...looks[a][0]].some((line) => looks[a][1].has(line) && !looks[b][0].has(line) && !looks[b][1].has(line));
      const drew = pairs.filter(([a, b]) => own(a, b) || own(b, a));
      result.same = (result.same ?? pairs).filter((pair) => !drew.includes(pair));
      if (control.start >= 0) { await pick(control, control.start); await settled(); }
    }
  };
  for (const scene of Object.keys(scenes)) await walkScene(scene, false);
  // What a choice draws can come after a quiet moment on a busy machine: a count from the daemon, a
  // mail's frame loading again. So a pair that looked the same is looked at again, with more time.
  quiet = 1200;
  for (const scene of Object.keys(scenes)) {
    if (results.some((result) => result && unexplained(result).length)) await walkScene(scene, true);
  }
  return results.filter(Boolean).map((r) => ({ ...r, same: r.same.map((pair) => named(r, pair)) }));
}
