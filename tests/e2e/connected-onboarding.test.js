/**
 * E2E: the onboarding tour. A first run is three steps (splash -> where your
 * mail lives -> add account); a replay with accounts is the splash alone.
 *
 * Every OTHER spec boots with `onboardingComplete` seeded true (wdio.conf.js
 * `beforeSession`, the same way wdio.screenshots.conf.js already seeds it) so
 * the tour never shows. This is the one spec that clears the flag and walks it.
 *
 * Accounts already exist in the e2e fixture (wdio.conf.js's MOCK_ACCOUNTS),
 * so what runs here is the replay: the splash, then straight back to the
 * mailbox (src/components/onboarding/steps.js: onboardingSteps). The storage
 * and account steps only show with no accounts, which the fixture cannot
 * give; their flow is covered by onboardingThreeSteps.test.jsx.
 *
 * The tour runs in GERMAN here, and not incidentally: the layout defects this
 * spec guards against are all "the string is longer than the box", and German
 * is where the catalog's longest strings live.
 */

import { waitForApp } from './helpers.js';

/**
 * Everything that scrolls on the current onboarding screen: the page itself,
 * any box inside it whose content runs past it, and a footer pushed below the
 * window. "No onboarding page scrolls" is the rule; an empty list proves it.
 */
async function scrollersOnScreen(where) {
  return browser.execute((label) => {
    const out = [];
    const page = document.querySelector('.onboarding-page');
    if (!page) return [`${label}: no onboarding page`];
    for (const el of [page, ...page.querySelectorAll('*')]) {
      const style = getComputedStyle(el);
      const scrolls = /(auto|scroll)/.test(style.overflowY) || el === page;
      if (scrolls && el.scrollHeight - el.clientHeight > 1) {
        out.push(`${label}: ${el.className || el.tagName} scrolls ${el.scrollHeight} in ${el.clientHeight}`);
      }
    }
    const footer = page.querySelector('.onboarding-footer');
    if (!footer) out.push(`${label}: no footer`);
    else if (footer.getBoundingClientRect().bottom - window.innerHeight > 1) out.push(`${label}: footer below the window`);
    return out;
  }, where);
}

describe('onboarding', function () {
  this.timeout(120_000);

  before(async function () {
    await waitForApp();
  });

  after(async function () {
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setOnboardingComplete(true));
  });

  it('replays as one screen: language, then Continue goes straight to the mailbox', async function () {
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setOnboardingComplete(false));
    await $('[data-testid="onboarding-splash"]').waitForExist({ timeout: 10000 });

    // Nothing precedes the splash, so there is nothing to go back to; one
    // screen has no progress to show and no tour to skip.
    expect(await $('[data-testid="onboarding-back"]').isExisting()).toBe(false);
    expect(await $('.onboarding-progress').isExisting()).toBe(false);
    expect(await $('[data-testid="onboarding-skip"]').isExisting()).toBe(false);

    await $('[data-testid="onboarding-language-de"]').click();
    await browser.waitUntil(
      async () => browser.execute(() => window.__SETTINGS_STORE__.getState().language === 'de'),
      { timeout: 5000, timeoutMsg: 'picking Deutsch on the splash did not switch the language' },
    );
    await $('[data-testid="onboarding-continue"]').click();

    // A replay finishes here, without the first-account arrival animation.
    await $('[data-testid="sidebar"]').waitForExist({ timeout: 15000 });
    expect(await browser.execute(() => window.__SETTINGS_STORE__.getState().onboardingComplete)).toBe(true);
    expect(await $('[data-testid="onboarding-splash"]').isExisting()).toBe(false);
  });

  /**
   * The rule: no onboarding screen scrolls. Walked in German (the longest
   * strings), at the default window and at the minimum height.
   */
  it('fits the splash without scrolling, at 1200x800 and 900x600', async function () {
    const original = await browser.getWindowSize();
    const found = [];
    try {
      for (const [w, h] of [[1200, 800], [900, 600]]) {
        await browser.setWindowSize(w, h);
        await browser.execute(() => window.__SETTINGS_STORE__.getState().setOnboardingComplete(true));
        await $('[data-testid="sidebar"]').waitForExist({ timeout: 15000 });
        await browser.execute(() => window.__SETTINGS_STORE__.getState().setOnboardingComplete(false));
        await $('[data-testid="onboarding-splash"]').waitForExist({ timeout: 10000 });
        await $('[data-testid="onboarding-language-de"]').click();
        await browser.pause(300);
        found.push(...await scrollersOnScreen(`${w}x${h} splash`));
      }
    } finally {
      await browser.execute(() => window.__SETTINGS_STORE__.getState().setOnboardingComplete(true));
      await browser.setWindowSize(original.width, original.height);
    }
    expect(found).toEqual([]);
  });
});
