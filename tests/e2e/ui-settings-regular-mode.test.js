/**
 * E2E: Settings' Regular mode (UI-only).
 *
 * A fresh install opens Settings in Regular: seven destinations with their everyday controls and a
 * "Show advanced settings" switch under the menu. Every existing profile is Advanced (the settings
 * store's v19 migration), and so is this harness: wdio.conf.js seeds `mailvault-settings` at
 * version 4. So the spec turns the switch off through the UI first, walks Regular, and turns it
 * back on in `after`.
 *
 * Real controls only: ui-* specs run in CI's headless build, which has no VITE_E2E store seam.
 * Copy comes from the English catalog, so a reworded label fails here as a label, not a timeout.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { waitForApp, openSettings, closeSettings, clickSettingsNav } from './helpers.js';

const en = JSON.parse(readFileSync(new URL('../../src/i18n/locales/en.json', import.meta.url), 'utf8'));
const L = (key) => {
  if (typeof en[key] !== 'string') throw new Error(`en.json has no ${key}`);
  return en[key];
};

const SETTINGS = '[data-testid="settings-page"]';
const NAV = `${SETTINGS} nav.settings-navigation`;
// The sidebar's switch: a narrow window draws a second one in its header picker.
const SWITCH = `${NAV} .settings-mode-toggle [role="switch"]`;
const REGULAR_MENU = [
  L('settings.appearance.appearance'), L('settings.mode.mail'), L('settings.tab.accounts'), L('settings.accounts.tabDevices'),
  L('settings.tab.backup'), L('settings.tab.billing'), L('settings.tab.help'),
];
const MORE_IN_ADVANCED = L('settings.mode.moreInAdvanced_other').replace('{{count}}', '').trim();

const wait = (predicate, message, timeout = 10_000) => browser.waitUntil(predicate, { timeout, interval: 150, timeoutMsg: message });

const settingsOpen = () => browser.execute((sel) => {
  const el = document.querySelector(sel);
  return el?.getAttribute('role') === 'dialog' && el.offsetHeight > 0
    && !el.closest('[hidden], [inert], [aria-hidden="true"]') && getComputedStyle(el).visibility !== 'hidden';
}, SETTINGS);

/** The switch's state: true (Advanced), false (Regular), null when it is not on screen. */
const advancedOn = () => browser.execute((sel) => {
  // A visually hidden checkbox inside the drawn toggle: the toggle says whether it is on screen.
  const control = document.querySelector(sel);
  if (!control || !(control.closest('.toggle-switch')?.offsetHeight > 0)) return null;
  return control.checked;
}, SWITCH);

async function setAdvanced(on) {
  const now = await advancedOn();
  assert.notEqual(now, null, 'The "Show advanced settings" switch is not in the settings menu');
  if (now === on) return;
  await browser.execute((sel) => document.querySelector(sel).click(), SWITCH);
  await wait(async () => (await advancedOn()) === on, `Show advanced settings did not turn ${on ? 'on' : 'off'}`);
}

/**
 * The menu's page names, top to bottom, read from each item's label (an Advanced-only page's
 * item also holds its "Advanced" tag). Search results are not the menu.
 */
const menuNames = () => browser.execute((nav) => {
  const root = document.querySelector(nav);
  if (!root) return null;
  const nameOf = (item) => {
    const own = item.querySelector('.settings-nav-label');
    if (own) return own.textContent.trim();
    const copy = item.cloneNode(true);
    copy.querySelectorAll('.settings-adv-tag').forEach((tag) => tag.remove());
    return copy.textContent.trim();
  };
  return [...root.querySelectorAll('.settings-nav-pages .settings-nav-item:not(.settings-search-result), .settings-nav-footer .settings-nav-item')]
    .filter((item) => item.offsetHeight > 0).map(nameOf);
}, NAV);

const waitForMenu = async (expected, why) => {
  await wait(async () => JSON.stringify(await menuNames()) === JSON.stringify(expected),
    `${why}: menu was ${JSON.stringify(await menuNames())}`);
};

/** Type into the menu's search field the way React hears typing. */
const search = (text) => browser.execute((nav, value) => {
  const input = document.querySelector(`${nav} .settings-search input`);
  if (!input) return false;
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}, NAV, text);

/** The search results in the menu: their names and whether each carries the Advanced tag. */
const results = () => browser.execute((nav) => [...document.querySelectorAll(`${nav} .settings-search-result`)]
  .filter((item) => item.offsetHeight > 0)
  .map((item) => ({
    name: (item.querySelector('.settings-search-result-copy > span')?.textContent || item.textContent).trim(),
    tagged: !!item.querySelector('.settings-adv-tag'),
  })), NAV);

async function openFirstSwipeResult() {
  assert.equal(await search('swipe'), true, 'No search field in the settings menu');
  await wait(async () => (await results()).length > 0, 'Searching "swipe" found nothing');
  const found = await results();
  assert.ok(found.every((result) => result.tagged), `Every "swipe" result is Advanced and must carry the tag: ${JSON.stringify(found)}`);
  await browser.execute((nav) => [...document.querySelectorAll(`${nav} .settings-search-result`)]
    .find((item) => item.offsetHeight > 0).click(), NAV);
}

const banner = () => browser.execute((sel) => {
  const el = document.querySelector(`${sel} .settings-peek-banner`);
  return el && el.offsetHeight > 0 ? el.textContent.trim() : null;
}, SETTINGS);

const content = () => browser.execute(() => {
  const el = document.querySelector('[data-testid="settings-page"] [data-testid="settings-content"]');
  return el ? { page: el.dataset.page, text: el.innerText || '' } : null;
});

async function reopenSettings() {
  await closeSettings();
  await wait(async () => !(await settingsOpen()), 'Settings did not close');
  await openSettings();
}

describe('Settings: Regular mode', function () {
  this.timeout(120_000);
  let ready = false;

  before(async function () {
    ready = (await waitForApp()) === 'ready';
    if (!ready) this.skip();
    await openSettings();
    // Under 700px the menu (and its switch) give way to a page picker; this spec reads the menu.
    assert.notEqual(await advancedOn(), null,
      'The settings menu is not on screen (a window under 700px wide hides it), so its switch cannot be read');
    assert.equal(await advancedOn(), true, 'The harness seed (mailvault-settings v4) should migrate to Advanced');
  });

  after(async function () {
    if (!ready) return;
    // Leave the profile Advanced, as the seed made it, for anything after this spec.
    try {
      if (!(await settingsOpen())) await openSettings();
      await search('');
      await setAdvanced(true);
    } finally {
      await closeSettings();
    }
  });

  it('turns Show advanced settings off from the menu, leaving the seven Regular destinations', async function () {
    await setAdvanced(false);
    await waitForMenu(REGULAR_MENU, 'Regular did not list its seven destinations');
  });

  it('shows Theme, Color palette, Text size and Language on Regular Appearance, and the way into Advanced', async function () {
    assert.equal(await clickSettingsNav(L('settings.appearance.appearance')), true);
    await wait(async () => (await content())?.page === 'appearance', 'Appearance did not open');
    const { text } = await content();
    for (const key of ['settings.appearance.theme', 'settings.colors.palette', 'settings.text.size', 'settings.tab.language']) {
      assert.ok(text.includes(L(key)), `Regular Appearance has no "${L(key)}" row`);
    }
    const more = await browser.execute(() => {
      const button = document.querySelector('[data-testid="settings-page"] [data-testid="settings-content"] .settings-more-advanced');
      return button && button.offsetHeight > 0 ? button.textContent.trim() : null;
    });
    assert.ok(more && more.includes(MORE_IN_ADVANCED), `No "${MORE_IN_ADVANCED}" link under Regular Appearance (saw ${JSON.stringify(more)})`);
    // The full page's section tabs belong to Advanced.
    const sidebarTab = await browser.execute((name) => [...document.querySelectorAll('[data-testid="settings-page"] [role="tab"]')]
      .some((tab) => tab.offsetHeight > 0 && tab.textContent.trim() === name), L('settings.appearance.section.sidebar'));
    assert.equal(sidebarTab, false, 'Regular Appearance shows the full page\'s Sidebar tab');
  });

  it('finds an Advanced setting by search and peeks at it, Advanced staying off; picking a page ends the peek', async function () {
    await openFirstSwipeResult();
    await wait(async () => (await banner()) !== null, 'Opening an Advanced result showed no peek banner');
    assert.ok((await banner()).includes(L('settings.mode.peekBanner')), `Unexpected banner: ${await banner()}`);
    await wait(async () => (await content())?.text.includes(L('settings.behavior.swipe.title')),
      `The peek does not show the "${L('settings.behavior.swipe.title')}" setting`);
    assert.equal(await advancedOn(), false, 'Peeking turned Advanced on');
    await waitForMenu(REGULAR_MENU, 'The menu left Regular during a peek');

    assert.equal(await clickSettingsNav(L('settings.appearance.appearance')), true);
    await wait(async () => (await banner()) === null, 'Picking Appearance did not end the peek');
    assert.equal((await content())?.page, 'appearance');
    assert.equal(await advancedOn(), false);
  });

  it('keeps Advanced on from the peek banner: the full menu, only its expert pages tagged Advanced', async function () {
    await openFirstSwipeResult();
    await wait(async () => (await banner()) !== null, 'Opening an Advanced result showed no peek banner');
    const kept = await browser.execute((sel, label) => {
      const button = [...document.querySelectorAll(`${sel} .settings-peek-banner button`)].find((item) => item.textContent.trim() === label);
      if (!button) return false;
      button.click();
      return true;
    }, SETTINGS, L('settings.mode.keepAdvanced'));
    assert.equal(kept, true, `The peek banner has no "${L('settings.mode.keepAdvanced')}" button`);
    await wait(async () => (await advancedOn()) === true, 'Keep advanced on did not turn the switch on');
    await wait(async () => (await banner()) === null, 'The banner stayed after Keep advanced on');

    const views = L('views.section');
    await wait(async () => ((await menuNames()) || []).includes(views), `The full menu has no ${views}`);
    assert.ok((await menuNames()).length > REGULAR_MENU.length, `The full menu is no longer than Regular's: ${JSON.stringify(await menuNames())}`);
    const expert = L('settings.tab.diagnostics');
    const tag = await browser.execute((nav, name) => {
      const item = [...document.querySelectorAll(`${nav} .settings-nav-item`)]
        .find((el) => el.querySelector('.settings-nav-label')?.textContent.trim() === name);
      if (!item) return null;
      const own = item.querySelector('.settings-adv-tag');
      const described = item.getAttribute('aria-describedby');
      return {
        tag: own ? own.textContent.trim() : null,
        hidden: own?.getAttribute('aria-hidden') || null,
        describedByTag: !!own && !!described && described.split(/\s+/).includes(own.id),
      };
    }, NAV, expert);
    assert.ok(tag, `No ${expert} item with a .settings-nav-label`);
    assert.equal(tag.tag, L('settings.mode.advancedTag'), `${expert} does not carry the Advanced tag`);
    assert.equal(tag.hidden, 'true', 'The Advanced tag is not aria-hidden');
    assert.equal(tag.describedByTag, true, `${expert} is not aria-describedby its Advanced tag`);
    // Any other page carries no tag, Advanced or not.
    const otherTagged = await browser.execute((nav, names) => [...document.querySelectorAll(`${nav} .settings-nav-item`)]
      .some((el) => names.includes(el.querySelector('.settings-nav-label')?.textContent.trim()) && !!el.querySelector('.settings-adv-tag')),
    NAV, [L('settings.appearance.appearance'), views]);
    assert.equal(otherTagged, false, 'Appearance or Views carries the Advanced tag');
  });

  it('turns Advanced off again, and Settings closed and reopened is still Regular', async function () {
    await setAdvanced(false);
    await waitForMenu(REGULAR_MENU, 'Turning Advanced off did not bring back the Regular menu');
    await reopenSettings();
    assert.equal(await advancedOn(), false, 'Reopened Settings came back Advanced');
    await waitForMenu(REGULAR_MENU, 'Reopened Settings did not list the seven Regular destinations');
  });
});
