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

/** Each tab of the lesson in view switches (real clicks), and each tab's options take. */
export async function exerciseLesson(n) {
  const tabs = await browser.execute(() => document.querySelectorAll('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]').length);
  let groups = 0;
  let taken = 0;
  const add = (r) => { groups += r.groups; taken += r.taken; };
  if (tabs) {
    for (let i = 0; i < tabs; i += 1) {
      await realClick('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]', i);
      await wait(() => browser.execute((j) => document.querySelectorAll('[data-testid="lifecycle-message"] .tip-tabs [role="tab"]')[j]
        ?.getAttribute('aria-selected') === 'true', i), `lesson ${n}: tab ${i + 1} did not switch`);
      add(await exerciseOptions(n));
    }
  } else {
    add(await exerciseOptions(n));
  }
  return { tabs, groups, taken };
}

/** The lessons in the thread, oldest first: id and when each came (the lifecycle store's rows). */
export const threadRows = () => browser.execute(() => window.__LIFECYCLE_STORE__.getState().rows
  .filter((r) => r.kind === 'tip').sort((a, b) => a.atMs - b.atMs).map((r) => ({ id: r.id, atMs: r.atMs })));
