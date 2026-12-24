/**
 * Shared by the lessons' e2e specs (connected-lessons-*): the reader, the lessons' thread, picking
 * a lesson in Settings, and working every option a lesson offers with real clicks.
 */

export const THREAD = 'MailVault onboarding';
export const wait = (fn, timeoutMsg, timeout = 10_000) => browser.waitUntil(fn, { timeout, interval: 150, timeoutMsg });
export const setting = (key) => browser.execute((k) => window.__SETTINGS_STORE__.getState()[k], key);

/** A scripted click (no hit-testing): for links and rows whose place on screen is not the point. */
export const click = (selector, index = 0) => browser.execute((s, i) => {
  const el = document.querySelectorAll(s)[i];
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  el.click();
  return true;
}, selector, index);

/**
 * A click where a person's lands, on the `index`-th match: scrolled into view, the element under its
 * centre (elementFromPoint) gets the click, so an overlay, `inert` or a covering sample shows as a
 * failure (tauri-wd cannot resolve element references for a WebDriver click).
 */
export async function realClick(selector, index = 0) {
  const result = await browser.execute((s, i) => {
    const node = document.querySelectorAll(s)[i];
    if (!node) return 'missing';
    node.scrollIntoView({ block: 'center', behavior: 'instant' });
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return 'hidden';
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!hit || (hit !== node && !node.contains(hit))) return `covered by ${hit?.tagName}.${hit?.className || ''}`;
    hit.click();
    return 'clicked';
  }, selector, index);
  if (result !== 'clicked') throw new Error(`could not click ${selector} [${index}]: ${result}`);
}

/** What the reader shows: its title, whether it is a live lesson (no preview, nothing inert). */
export const reader = () => browser.execute(() => {
  const msg = document.querySelector('[data-testid="lifecycle-message"]');
  if (!msg) return null;
  return {
    title: msg.querySelector('h2')?.textContent || '',
    kind: msg.dataset.kind,
    live: !msg.closest('[inert]') && !msg.querySelector('[inert]:has([data-testid="tip-option"]), [data-testid="tip-peek"]'),
    date: msg.querySelector('[data-testid="lifecycle-message-date"]')?.textContent || '',
  };
});

export const settingsOpen = () => browser.execute(() => !!document.querySelector('[data-testid="settings-content"]'));
export const settingsPage = () => browser.execute(() => document.querySelector('[data-testid="settings-content"]')?.dataset.page || null);

/** Settings > Help, the Lessons card: each row's title, in order. */
export async function openLessonsCard() {
  await browser.execute(() => window.__MAIL_STORE__.getState().requestSettingsTab('help', { section: 'lessons' }));
  await wait(async () => (await browser.execute(() => document.querySelectorAll('[data-testid="lesson-row"]').length)) === 25,
    'Settings > Help did not list the 25 lessons');
  return browser.execute(() => [...document.querySelectorAll('[data-testid="lesson-row"]')]
    .map((row) => row.querySelectorAll('span')[1]?.textContent || ''));
}

/** Pick lesson `n` in Settings: Settings closes and the lesson opens live in the reader. */
export async function pick(n) {
  const titles = await openLessonsCard();
  const title = titles[n - 1];
  expect(title).toBeTruthy();
  await click('[data-testid="lesson-row"]', n - 1);
  await wait(async () => (await reader())?.title === title, `lesson ${n} ("${title}") did not open in the reader`);
  await wait(async () => !(await settingsOpen()), `Settings stayed open after picking lesson ${n}`);
  const shown = await reader();
  expect({ n, live: shown.live, dated: shown.date.length > 0 }).toEqual({ n, live: true, dated: true });
  return title;
}

/**
 * The setting as the settings store holds it, when it is a plain value there; else undefined (a
 * setting of the theme store, or one the lesson reads out of a larger value: its card's state is
 * read from the store all the same). `undefined` does not cross WebDriver: a sentinel does.
 */
const OTHER = '__not-a-plain-setting__';
const storeValue = async (key) => {
  const held = await browser.execute((k, other) => {
    const state = window.__SETTINGS_STORE__.getState();
    if (!(k in state)) return other;
    const v = state[k];
    return v === null || ['string', 'number', 'boolean'].includes(typeof v) ? String(v) : other;
  }, key, OTHER);
  return held === OTHER ? undefined : held;
};

const OPTION = (key) => `[data-testid="lifecycle-message"] [data-testid="tip-option"][data-setting="${key}"]`;

/**
 * Every option group in view: each option a person can take now (not refused, not Premium for a
 * free user) is clicked for real and must take: its card turns on and, for a plain setting, the
 * settings store holds its value. A refused option must say why. Answers the options taken.
 */
export async function exerciseOptions(n) {
  const groups = await browser.execute(() => [...new Set([...document.querySelectorAll('[data-testid="lifecycle-message"] [data-testid="tip-option"]')]
    .map((b) => b.dataset.setting))]);
  let taken = 0;
  for (const key of groups) {
    const options = await browser.execute((sel) => [...document.querySelectorAll(sel)].map((b) => ({
      value: b.dataset.value,
      on: b.getAttribute('aria-pressed') === 'true',
      disabled: b.disabled,
      premium: !!b.querySelector('[data-testid="tip-option-premium"]'),
      reason: b.disabled ? (b.querySelector('.text-xs')?.textContent || '') : '',
    })), OPTION(key));
    // The one on now last, so the lesson ends where it started and every other option was a change.
    const order = [...options.keys()].sort((a, b) => Number(options[a].on) - Number(options[b].on));
    for (const i of order) {
      const option = options[i];
      if (option.disabled) {
        expect({ n, key, value: option.value, says: option.reason.length > 0 }).toEqual({ n, key, value: option.value, says: true });
        continue;
      }
      if (option.premium) continue;
      await realClick(OPTION(key), i);
      await wait(() => browser.execute((sel, v) => document.querySelector(`${sel}[data-value="${CSS.escape(v)}"]`)
        ?.getAttribute('aria-pressed') === 'true', OPTION(key), option.value),
      `lesson ${n}: picking ${key} = ${option.value} did not take`);
      const held = await storeValue(key);
      // The one already on is a way back, not a change: its card may read a derived state (lesson
      // 24's tracker blocking, off for a free user whatever is stored).
      if (held !== undefined && !option.on) expect({ n, key, held }).toEqual({ n, key, held: option.value });
      taken += 1;
    }
  }
  return { groups: groups.length, taken };
}

/**
 * Each tab of the lesson in view switches (real clicks), and each tab's options take. `cards`: each
 * card is also clicked all over with the mouse (exerciseCards).
 */
export async function exerciseLesson(n, { cards = false } = {}) {
  const tabs = await browser.execute(() => document.querySelectorAll('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]').length);
  let groups = 0;
  let taken = 0;
  let clicks = 0;
  const add = async (r) => { groups += r.groups; taken += r.taken; if (cards) clicks += await exerciseCards(n); };
  if (tabs) {
    for (let i = 0; i < tabs; i += 1) {
      await realClick('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]', i);
      await wait(() => browser.execute((j) => document.querySelectorAll('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]')[j]
        ?.getAttribute('aria-selected') === 'true', i), `lesson ${n}: tab ${i + 1} did not switch`);
      await add(await exerciseOptions(n));
    }
  } else {
    await add(await exerciseOptions(n));
  }
  return { tabs, groups, taken, clicks };
}

/** The lessons in the thread, oldest first: id and when each came (the lifecycle store's rows). */
export const threadRows = () => browser.execute(() => window.__LIFECYCLE_STORE__.getState().rows
  .filter((r) => r.kind === 'tip').sort((a, b) => a.atMs - b.atMs).map((r) => ({ id: r.id, atMs: r.atMs })));

/**
 * A click as the mouse makes it, at viewport point (x, y): tauri-wd hit-tests there with WebKit's
 * own elementFromPoint and sends the mouse events to what it finds.
 */
export async function mouseClickAt(x, y) {
  await browser.performActions([{
    type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [
      { type: 'pointerMove', duration: 0, x, y, origin: 'viewport' },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ],
  }]);
  await browser.releaseActions();
}

/**
 * The places a person clicks on option card `index` of `selector` (tip-option buttons): its name,
 * and its sample's middle and four inner points, each with what WebKit hit-tests there. The card
 * is scrolled into the middle of the view first; points outside the view are left out.
 */
const cardPoints = (selector, index) => browser.execute((s, i) => {
  const button = document.querySelectorAll(s)[i];
  const card = button?.closest('[data-testid="tip-card"]');
  if (!card) return [];
  card.scrollIntoView({ block: 'center', behavior: 'instant' });
  const preview = card.querySelector('[data-testid="tip-preview"]');
  const spots = [['name', button.querySelector('b') || button, 0.5, 0.5]];
  if (preview) {
    spots.push(['sample middle', preview, 0.5, 0.5], ['sample top left', preview, 0.2, 0.2], ['sample top right', preview, 0.8, 0.2],
      ['sample bottom left', preview, 0.2, 0.8], ['sample bottom right', preview, 0.8, 0.8]);
  }
  const out = [];
  for (const [name, el, fx, fy] of spots) {
    const r = el.getBoundingClientRect();
    const x = Math.round(r.x + r.width * fx);
    const y = Math.round(r.y + r.height * fy);
    if (!r.width || !r.height || x <= 0 || y <= 0 || x >= innerWidth || y >= innerHeight) continue;
    const hit = document.elementFromPoint(x, y);
    out.push({
      name, x, y,
      inCard: !!hit && card.contains(hit),
      inert: !!hit?.closest('[inert]'),
      // A live control of the sample (play a sound, open the folder panel), or a playground whose
      // clicks stay in it by design (lesson 6's rows open in its own reader; the colour editors):
      // it does its own thing, not pick the card.
      control: !!hit?.closest(['button', 'input', '[role="button"]', '[role="slider"]', '[data-testid="actions-playground"]',
        '[data-testid="button-colours-sample"]', '[data-testid="custom-palette-editor"]'].map((c) => `[data-testid="tip-preview"] ${c}`).join(', ')),
      what: hit ? `${hit.tagName.toLowerCase()}${hit.dataset?.testid ? `[${hit.dataset.testid}]` : ''}.${String(hit.className || '').slice(0, 40)}` : 'nothing',
    });
  }
  return out;
}, selector, index);

const pressed = (selector, index) => browser.execute((s, i) => document.querySelectorAll(s)[i]?.getAttribute('aria-pressed') === 'true', selector, index);

/**
 * Every option card in view, clicked with the mouse wherever a person would: its name and all over
 * its sample. Each place must hit the card itself (nothing over it, nothing inert: WebKit drops a
 * click on an inert node) and pick the option. Before each click another option is picked (by its
 * name), so every click is a change. A group with one free option has nothing to switch from.
 */
export async function exerciseCards(n) {
  const keys = await browser.execute(() => [...new Set([...document.querySelectorAll('[data-testid="lifecycle-message"] [data-testid="tip-option"]')]
    .map((b) => b.dataset.setting))]);
  const bad = [];
  let clicks = 0;
  for (const key of keys) {
    const sel = OPTION(key);
    const free = await browser.execute((s) => [...document.querySelectorAll(s)]
      .map((b, i) => (!b.disabled && !b.querySelector('[data-testid="tip-option-premium"]') ? i : -1)).filter((i) => i >= 0), sel);
    if (free.length < 2) continue;
    const was = await browser.execute((s) => [...document.querySelectorAll(s)].findIndex((b) => b.getAttribute('aria-pressed') === 'true'), sel);
    for (const i of free) {
      const other = free.find((j) => j !== i);
      for (const point of await cardPoints(sel, i)) {
        if (point.control) continue;
        await realClick(sel, other);
        await wait(() => pressed(sel, other), `lesson ${n}: ${key} option ${other + 1} did not take by its name`);
        // A switch can move the page (lesson 18's Explorer takes the list): let it settle.
        await browser.pause(250);
        // The switch can redraw the card: where it is now.
        const now = (await cardPoints(sel, i)).find((p) => p.name === point.name);
        if (!now || now.control) continue;
        if (!now.inCard || now.inert) {
          bad.push(`${key}[${i}] ${now.name}: hit ${now.what}${now.inert ? ' (inert)' : ''}${now.inCard ? '' : ' (outside the card)'}`);
          continue;
        }
        await mouseClickAt(now.x, now.y);
        clicks += 1;
        try {
          await wait(() => pressed(sel, i), 'x', 3000);
        } catch {
          bad.push(`${key}[${i}] ${now.name}: a click on ${now.what} did not pick it`);
        }
      }
    }
    // The lesson's setting as it was: what comes after (the list, the thread's row) depends on it.
    if (was >= 0 && !(await pressed(sel, was))) {
      await realClick(sel, was);
      await wait(() => pressed(sel, was), `lesson ${n}: ${key} did not go back to option ${was + 1}`);
    }
  }
  expect({ n, bad }).toEqual({ n, bad: [] });
  return clicks;
}

/**
 * The thread's row in the list (or pinned above it), if this view shows it. It sits among the mail
 * at the time the newest lesson came, and the mock mailbox holds mail dated years ahead above it:
 * the list is scrolled through until the row is drawn (or its end is reached).
 */
export async function threadRow() {
  await browser.execute(() => {
    const cell = document.querySelector('[data-index]');
    let box = cell?.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    if (box) box.scrollTop = 0;
  });
  for (let step = 0; step < 80; step += 1) {
    const found = await threadRowNow();
    if (found) return found;
    const moved = await browser.execute(() => {
      const cell = document.querySelector('[data-index]');
      let box = cell?.parentElement;
      while (box && !(box.scrollHeight > box.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      if (!box || box.scrollTop + box.clientHeight >= box.scrollHeight - 2) return false;
      box.scrollTop += box.clientHeight * 0.8;
      return true;
    });
    if (!moved) return threadRowNow();
    await browser.pause(60);
  }
  return threadRowNow();
}
export const threadRowNow = () => browser.execute((subject) => {
  const row = [...document.querySelectorAll('[data-testid="lifecycle-list-row"], [data-testid="lifecycle-pinned-row"]')]
    .find((r) => r.innerText.includes(subject));
  return row ? {
    count: row.querySelector('[data-testid="lifecycle-thread-count"]')?.textContent || '1',
    unread: row.dataset.unread,
    pinned: row.dataset.testid === 'lifecycle-pinned-row',
    inSlot: !!row.closest('[data-index]'),
  } : null;
}, THREAD);

/** Open the lessons' thread from its row in the list (it opens the oldest unread lesson, else the newest). */
export async function openThread() {
  // A reload of All Inboxes puts the list on screen anew, 50 rows at a time, so a row found by one
  // call can be gone in the next: the click says whether it had a row, and one that had none is made again.
  await wait(async () => (await threadRow()) !== null && browser.execute((subject) => {
    const row = [...document.querySelectorAll('[data-testid="lifecycle-list-row"], [data-testid="lifecycle-pinned-row"]')]
      .find((r) => r.innerText.includes(subject));
    row?.click();
    return !!row;
  }, THREAD), `the "${THREAD}" row is not in the list`, 30_000);
  await wait(async () => !!(await reader()), 'the lessons\' thread did not open');
}
