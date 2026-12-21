/**
 * Settings always opens in a window of its own (never inside the main window),
 * remembers the size it was left at, and its sidebar never scrolls sideways:
 * every Advanced tag sits at the same inset from the right as the page icons
 * from the left, classic (non-overlay) scrollbars included.
 *
 * Other specs keep Settings in the main window under WebDriver; this one asks
 * for the real window through `__SETTINGS_IN_WINDOW__`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForApp } from './helpers.js';

// SETTINGS_WINDOW_SHOT=1 prints the screen as base64 for a look from outside the job clone
// (WebDriver's own screenshot redraws the DOM without its stylesheets).
const shot = (name) => {
  if (process.env.SETTINGS_WINDOW_SHOT !== '1' || process.platform !== 'darwin') return;
  try {
    const file = join(tmpdir(), `settings-window-${name}.png`);
    execFileSync('screencapture', ['-x', '-t', 'png', file]);
    console.log(`SETTINGS_WINDOW_SHOT ${name} ${readFileSync(file).toString('base64')}`);
  } catch (error) { console.log(`SETTINGS_WINDOW_SHOT ${name} failed ${error?.message}`); }
};

describe('Settings window', function () {
  this.timeout(120_000);
  let mainHandle;

  const settingsHandle = async () => {
    await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 2, {
      timeout: 15_000, interval: 200, timeoutMsg: 'Settings did not open a window of its own',
    });
    return (await browser.getWindowHandles()).find(handle => handle !== mainHandle);
  };
  const openFromMenu = async (payload) => {
    await browser.switchToWindow(mainHandle);
    await browser.executeAsync((p, done) => { window.__TAURI__.event.emit('open-settings', p).then(() => done(true)); }, payload ?? null);
  };
  const waitForSettingsPage = () => browser.waitUntil(() => browser.execute(() =>
    !!document.querySelector('[data-testid="settings-page"] .settings-nav-item')), {
    timeout: 15_000, interval: 200, timeoutMsg: 'the Settings window never showed its pages',
  });
  // From inside the Settings window: WebDriver's set-rect resizes the main window whatever the
  // current handle is.
  const resizeSettings = async (width, height) => {
    const result = await browser.executeAsync(async (w, h, done) => {
      try {
        await window.__TAURI__.window.getCurrentWindow().setSize(new window.__TAURI__.dpi.LogicalSize(w, h));
        done(true);
      } catch (error) { done(error?.message || String(error)); }
    }, width, height);
    expect(result).toBe(true);
    await browser.waitUntil(() => browser.execute((w, h) => Math.abs(window.innerWidth - w) <= 2 && Math.abs(window.innerHeight - h) <= 2, width, height), {
      timeout: 5_000, interval: 100, timeoutMsg: `the Settings window did not resize to ${width}x${height}`,
    });
  };
  const activePage = () => browser.execute(() => document.querySelector('[data-testid="settings-content"]')?.dataset.page || null);
  const closeSettingsWindows = async () => {
    for (const handle of await browser.getWindowHandles()) {
      if (handle === mainHandle) continue;
      await browser.switchToWindow(handle);
      await browser.closeWindow();
    }
    await browser.switchToWindow(mainHandle);
    await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 1, {
      timeout: 15_000, interval: 200, timeoutMsg: 'the Settings window did not close',
    });
  };

  before(async () => {
    await waitForApp();
    mainHandle = await browser.getWindowHandle();
    await browser.execute(() => { window.__SETTINGS_IN_WINDOW__ = true; });
  });

  afterEach(closeSettingsWindows);

  after(async () => {
    await browser.switchToWindow(mainHandle);
    await browser.execute(() => {
      delete window.__SETTINGS_IN_WINDOW__;
      window.__SETTINGS_STORE__?.setState({ settingsAdvanced: false });
    });
  });

  it('opens in a window of its own, never inside the main window', async () => {
    // The sidebar's gear (WebDriver's keys never reach the native menu's Cmd+,).
    expect(await browser.execute(() => {
      const gear = [...document.querySelectorAll('[data-testid="open-settings"]')].find(button => button.offsetHeight > 0);
      gear?.click();
      return !!gear;
    })).toBe(true);
    const handle = await settingsHandle();
    expect(await browser.execute(() => !!document.querySelector('[data-testid="settings-page"]'))).toBe(false);
    await browser.switchToWindow(handle);
    await waitForSettingsPage();
  });

  it('fills its window edge to edge, like the main window', async () => {
    await openFromMenu(null);
    await browser.switchToWindow(await settingsHandle());
    await waitForSettingsPage();
    // Wider than the in-page card's 1128px, then the floor.
    for (const [width, height] of [[1300, 860], [720, 420]]) {
      await resizeSettings(width, height);
      shot(`frame-${width}`);
      const frame = await browser.execute(() => {
        const panel = document.querySelector('[data-testid="settings-page"]');
        const box = panel.getBoundingClientRect();
        const root = document.documentElement;
        const caption = root.classList.contains('platform-win') ? parseFloat(getComputedStyle(root).getPropertyValue('--window-caption-h')) : 0;
        const heading = document.querySelector('.settings-sidebar-heading');
        // WebKit lays out in 1/64px steps: a whole pixel is a gap, a fraction is not.
        const gap = px => Math.abs(Math.round(px));
        return { left: gap(box.left), top: gap(box.top - caption), right: gap(window.innerWidth - box.right), bottom: gap(window.innerHeight - box.bottom),
          radius: getComputedStyle(panel).borderTopLeftRadius,
          lightsClear: !root.classList.contains('platform-mac') || parseFloat(getComputedStyle(heading).paddingLeft) >= 88 };
      });
      expect(frame).toEqual({ left: 0, top: 0, right: 0, bottom: 0, radius: '0px', lightsClear: true });
    }
  });

  it('takes the open window to the page asked for instead of opening another', async () => {
    await openFromMenu(null);
    const handle = await settingsHandle();
    await browser.switchToWindow(handle);
    await waitForSettingsPage();
    await openFromMenu({ tab: 'billing' });
    await browser.switchToWindow(handle);
    await browser.waitUntil(async () => (await activePage()) === 'billing', {
      timeout: 10_000, interval: 200, timeoutMsg: 'the open Settings window did not move to Billing',
    });
    expect((await browser.getWindowHandles()).length).toBe(2);
  });

  it('reopens at the size it was left at', async () => {
    await openFromMenu(null);
    await browser.switchToWindow(await settingsHandle());
    await waitForSettingsPage();
    await resizeSettings(1000, 640);
    const left = await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight }));
    // The size is written once a drag settles (300ms).
    await browser.pause(1_000);
    await closeSettingsWindows();
    await openFromMenu(null);
    await browser.switchToWindow(await settingsHandle());
    await waitForSettingsPage();
    const reopened = await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight }));
    expect(Math.abs(reopened.width - left.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(reopened.height - left.height)).toBeLessThanOrEqual(2);
  });

  it('never scrolls its sidebar sideways, and lines every Advanced tag up on the right', async () => {
    await openFromMenu(null);
    await browser.switchToWindow(await settingsHandle());
    await waitForSettingsPage();
    // The mini draws overlay scrollbars; users with "Show scroll bars: Always"
    // get classic ones, which take width from the sidebar.
    await browser.execute(() => {
      const style = document.createElement('style');
      style.textContent = '::-webkit-scrollbar { width: 16px; height: 16px; background: #888; } ::-webkit-scrollbar-thumb { background: #444; }';
      document.head.appendChild(style);
    });
    await resizeSettings(900, 560);
    const advanced = await browser.execute(() => {
      const toggle = document.querySelector('.settings-sidebar .settings-mode-toggle button, .settings-sidebar .settings-mode-toggle [role="switch"]');
      if (!document.querySelector('.settings-nav-item .settings-adv-tag')) toggle?.click();
      return !!toggle;
    });
    expect(advanced).toBe(true);
    await browser.waitUntil(() => browser.execute(() => document.querySelectorAll('.settings-nav-item .settings-adv-tag').length > 3), {
      timeout: 5_000, interval: 100, timeoutMsg: 'Advanced pages never showed their tags',
    });
    const layout = await browser.execute(() => {
      const pages = document.querySelector('.settings-nav-pages');
      const rows = [...document.querySelectorAll('.settings-nav-item')].filter(item => item.querySelector('.settings-adv-tag'));
      return {
        overflow: pages.scrollWidth - pages.clientWidth,
        rows: rows.map(item => {
          const box = item.getBoundingClientRect();
          const tag = item.querySelector('.settings-adv-tag').getBoundingClientRect();
          const icon = item.querySelector('.settings-nav-tile, svg').getBoundingClientRect();
          const label = item.querySelector('.settings-nav-label');
          const lines = Math.round(label.getBoundingClientRect().height / parseFloat(getComputedStyle(label).lineHeight));
          return { name: label?.textContent, oneWordOneLine: label.textContent.includes(' ') || lines === 1, right: Math.round(box.right - tag.right),
            left: Math.round(icon.left - box.left), fits: tag.right <= pages.getBoundingClientRect().left + pages.clientWidth };
        }),
      };
    });
    shot('sidebar-900');
    expect(layout.overflow).toBe(0);
    for (const row of layout.rows) {
      expect({ name: row.name, fits: row.fits, right: row.right, oneWordOneLine: row.oneWordOneLine })
        .toEqual({ name: row.name, fits: true, right: row.left, oneWordOneLine: true });
    }
    // At its smallest the page beside the sidebar does not scroll sideways either.
    await resizeSettings(720, 420);
    shot('min-720');
    const content = await browser.execute(() => {
      const pane = document.querySelector('[data-testid="settings-content"]');
      const pages = document.querySelector('.settings-nav-pages');
      return { pane: pane.scrollWidth - pane.clientWidth, pages: pages.scrollWidth - pages.clientWidth };
    });
    expect(content).toEqual({ pane: 0, pages: 0 });
  });

  it('shows no sideways scrollbar on any page at its smallest size', async () => {
    await openFromMenu(null);
    await browser.switchToWindow(await settingsHandle());
    await waitForSettingsPage();
    await resizeSettings(720, 420);
    await browser.execute(() => {
      const toggle = document.querySelector('.settings-sidebar .settings-mode-toggle button, .settings-sidebar .settings-mode-toggle [role="switch"]');
      if (!document.querySelector('.settings-nav-item .settings-adv-tag')) toggle?.click();
    });
    const count = await browser.execute(() => document.querySelectorAll('.settings-sidebar .settings-nav-item').length);
    expect(count).toBeGreaterThan(10);
    const offenders = [];
    for (let i = 0; i < count; i += 1) {
      await browser.execute(index => document.querySelectorAll('.settings-sidebar .settings-nav-item')[index].click(), i);
      await browser.pause(400);
      offenders.push(...await browser.execute(() => {
        const page = document.querySelector('[data-testid="settings-content"]')?.dataset.page;
        // A scroller that draws its bar: the tab strip hides its own (controls.css .tab-bar).
        const scrollers = [document.querySelector('[data-testid="settings-content"]'),
          ...document.querySelectorAll('[data-testid="settings-page"] *')].filter(el => {
          if (!el || el.offsetHeight === 0) return false;
          const style = getComputedStyle(el);
          return ['auto', 'scroll'].includes(style.overflowX) && style.scrollbarWidth !== 'none' && !el.classList.contains('tab-bar');
        });
        return scrollers.filter(el => el.scrollWidth - el.clientWidth > 1)
          .map(el => `${page}: ${el.tagName.toLowerCase()}.${[...el.classList].join('.')} +${el.scrollWidth - el.clientWidth}px`);
      }));
    }
    expect(offenders).toEqual([]);
  });
});
