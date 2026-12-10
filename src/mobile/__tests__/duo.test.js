// @vitest-environment jsdom
// The iPhone Duo (duo.js): told apart by its outer screen, 466pt wide (no other iPhone or iPad
// has it), and open when the window is larger than that screen. On it the root carries `mv-duo` (and `mv-duo-open`
// while unfolded): every back control moves to the right side and clears the rounded corners, and
// Import from computer sits centered in the right half of the open screen. Other phones and iPads
// keep the back control top left.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { duoState, watchDuo } from '../duo.js';

const css = readFileSync(resolve(__dirname, '../mobile.css'), 'utf8');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The declarations of the first rule whose selector list is exactly `selector`. */
const rule = (selector) => css.match(new RegExp(`(?:^|[\\n}])\\s*${esc(selector)}\\s*\\{([^}]*)\\}`))?.[1] ?? '';

describe('duoState', () => {
  // Measured on the device: WebKit's window.screen keeps the outer (closed) display, 466x678,
  // even unfolded; the window there is the open screen less its safe areas, 867x635.
  const closedScreen = { width: 466, height: 678 };

  it('the open Duo: the window outgrows the closed screen, either way round', () => {
    expect(duoState(closedScreen, { width: 867, height: 635 })).toBe('open');
    expect(duoState(closedScreen, { width: 635, height: 867 })).toBe('open');
  });

  it('the closed Duo, upright or on its side', () => {
    expect(duoState(closedScreen, { width: 466, height: 678 })).toBe('closed');
    expect(duoState({ width: 678, height: 466 }, { width: 678, height: 432 })).toBe('closed');
  });

  it('a screen that reports the open size reads open', () => {
    expect(duoState({ width: 951, height: 669 }, { width: 867, height: 635 })).toBe('open');
  });

  it('every other iPhone and iPad is not a Duo', () => {
    for (const [width, height] of [[375, 667], [393, 852], [402, 874], [430, 932], [440, 956], [744, 1133], [820, 1180], [1024, 1366], [0, 0]]) {
      expect(duoState({ width, height }, { width, height })).toBe(null);
    }
  });
});

describe('watchDuo', () => {
  let stop;
  afterEach(() => {
    stop?.();
    document.documentElement.className = '';
  });

  const fakeWindow = (width, height) => {
    const listeners = new Set();
    return {
      screen: { width, height },
      innerWidth: width,
      innerHeight: height,
      addEventListener: (_, fn) => listeners.add(fn),
      removeEventListener: (_, fn) => listeners.delete(fn),
      fire() { listeners.forEach((fn) => fn()); },
      resize(w, h) {
        this.screen = { width: w, height: h };
        this.innerWidth = w;
        this.innerHeight = h;
        listeners.forEach((fn) => fn());
      },
    };
  };

  it('marks the root and follows a fold', () => {
    const win = fakeWindow(466, 678);
    stop = watchDuo(win, document.documentElement);
    const root = document.documentElement.classList;
    expect(root.contains('mv-duo')).toBe(true);
    expect(root.contains('mv-duo-open')).toBe(false);
    win.innerWidth = 867;
    win.innerHeight = 635;
    win.fire();
    expect(root.contains('mv-duo')).toBe(true);
    expect(root.contains('mv-duo-open')).toBe(true);
  });

  it('leaves another phone unmarked', () => {
    stop = watchDuo(fakeWindow(393, 852), document.documentElement, () => 84);
    expect(document.documentElement.classList.contains('mv-duo')).toBe(false);
    expect(document.documentElement.classList.contains('mv-duo-rail')).toBe(false);
  });

  it('marks the rail when the right safe area is at least 60pt, folded or open, and measures it again on a fold', () => {
    let rail = 84;
    const win = fakeWindow(466, 678);
    stop = watchDuo(win, document.documentElement, () => rail);
    const root = document.documentElement.classList;
    expect(root.contains('mv-duo-rail')).toBe(true);
    rail = 0;
    win.fire();
    expect(root.contains('mv-duo-rail')).toBe(false);
    expect(root.contains('mv-duo')).toBe(true);
    rail = 59;
    win.fire();
    expect(root.contains('mv-duo-rail')).toBe(false);
    rail = 84;
    win.innerWidth = 867;
    win.innerHeight = 635;
    win.fire();
    expect(root.contains('mv-duo-rail')).toBe(true);
    expect(root.contains('mv-duo-open')).toBe(true);
  });
});

const src = (name) => readFileSync(resolve(__dirname, '..', name), 'utf8');

describe('Duo styles', () => {
  it('every back control is marked, so the Duo can place it', () => {
    expect(src('icons.jsx')).toMatch(/className=\{`mv-back \$\{className\}`\}[^>]*data-mv-back/);
    expect(src('onboarding/Onboarding.jsx')).toMatch(/data-mv-back[^>]*data-testid="onboarding-back"|data-testid="onboarding-back"[^>]*data-mv-back/);
    expect(src('ImportFromDesktop.jsx').match(/data-mv-back/g)).toHaveLength(2);
  });

  it('closed with no rail: the back sits at the right end of its bar', () => {
    expect(rule('.mv-duo .mv-back')).toMatch(/order: 99/);
    expect(rule('.mv-duo .mv-back')).toMatch(/margin-inline-start: auto/);
    expect(rule('.mv-duo .mv-viewer__bar > .mv-viewer__back')).toMatch(/margin-inline-start: 0/);
    expect(rule('.mv-duo .mv-add__bar')).toMatch(/justify-content: flex-end/);
    expect(rule('.mv-duo:not(.mv-duo-open):not(.mv-duo-rail) .mv-tour__bar > [data-mv-back]')).toMatch(/grid-column: 3/);
    expect(rule('.mv-duo:not(.mv-duo-open):not(.mv-duo-rail) .mv-tour__bar > .mv-tour__skip')).toMatch(/grid-column: 1/);
  });

  it("with a rail (open, or folded with one): the back is a pill in it under the status cluster, as Mail's actions", () => {
    // :root lifts it over the shared settings rule for icon buttons
    // (`.mv-shared-ui button:has(> svg:only-child)`, 0-2-2), which held Settings' chevron at 46pt.
    expect(rule(':root.mv-duo-open [data-mv-back]')).toBe('');
    const pill = rule(':root.mv-duo-rail [data-mv-back]');
    expect(pill).toMatch(/width: auto/);
    expect(pill).toMatch(/min-width: 56px/);
    expect(pill).toMatch(/position: fixed/);
    expect(pill).toMatch(/top: calc\(var\(--mv-safe-top\) \+ \d+px\)/);
    expect(pill).toMatch(/right: max\(8px, calc\(\(var\(--mv-safe-right\) - 56px\) \/ 2\)\)/);
    expect(pill).toMatch(/border-radius: 999px/);
    // Folded, the clock cluster reaches about 152pt down the rail: the pill sits under it.
    expect(rule(':root.mv-duo-rail:not(.mv-duo-open) [data-mv-back]')).toMatch(/top: calc\(var\(--mv-safe-top\) \+ 150px\)/);
  });

  it('clears the rounded corners at the top and right', () => {
    expect(rule(':root.mv-duo')).toMatch(/--mv-safe-top: max\(env\(safe-area-inset-top\), var\(--mv-inset-top, 0px\), \d+px\)/);
    expect(rule(':root.mv-duo')).toMatch(/--mv-safe-right: max\(env\(safe-area-inset-right\), var\(--mv-inset-right, 0px\), \d+px\)/);
  });

  it('open: setup (the tour, Add account, Import from computer) is centered in the right half', () => {
    expect(rule('.mv-duo-open .mv-add')).toMatch(/margin-inline-start: 50%/);
    expect(rule('.mv-duo-open .mv-add > *')).toMatch(/margin-inline: auto/);
    expect(rule('.mv-duo-open .mv-tour__body, .mv-duo-open .mv-tour__actions')).toMatch(/margin-inline: 50% 0/);
    expect(rule('.mv-duo-open .mv-import-scan')).toMatch(/left: 50%/);
  });

  it("Settings and Help: each row's button sits at the right end of its row, on the Duo only", () => {
    // A stacked settings row (one column on a phone) whose control is a button, a toggle or a group
    // of them: the control goes to the row's end. A select or a text field keeps the full width.
    expect(rule('.mv-duo .mv-shared-ui :is(.setting-row-control, .settings-editor-field-control):not(:has(> :is(select, input, textarea)))')).toMatch(/justify-self: end/);
    expect(rule('.mv-duo .mv-shared-ui :is(.setting-row-control, .settings-editor-field-control) > .flex')).toMatch(/justify-content: flex-end/);
    expect(rule('.mv-duo [data-mv-help] [data-testid] > :last-child')).toMatch(/margin-inline-start: auto/);
    // The drawer's Settings row.
    expect(rule('.mv-duo .mv-drawer__footer .mv-folder')).toMatch(/justify-content: flex-end/);
    // Nothing of it reaches another phone or an iPad.
    for (const sel of ['.setting-row-control', '.settings-editor-field-control', '[data-mv-help]', '.mv-drawer__footer']) {
      const lines = css.split('\n').filter((l) => l.includes(sel) && /justify|margin-inline-start: auto/.test(l));
      for (const l of lines) expect(l).toMatch(/\.mv-duo/);
    }
  });

  it('the open Duo keeps its right rail for Back and close only: compose stays over the list', () => {
    expect(rule(':root.mv-duo-open .mv-app--split > .mv-fab')).toBe('');
    expect(css).not.toMatch(/mv-duo-open[^{]*\.mv-fab/);
    // The selection bar stops short of the rail.
    expect(rule(':root.mv-duo-rail .mv-selbar')).toMatch(/inset-inline-end: calc\(var\(--mv-safe-right\) \+ 12px\)/);
  });

  it("the docked email's close is the rail pill, under a list's Back, hidden under a layer above it", () => {
    expect(rule(':root.mv-duo-open .mv-app:has(> .mv-view) .mv-viewer__close[data-mv-back]')).toMatch(/top: calc\(var\(--mv-safe-top\) \+ 172px\)/);
    expect(rule(':root.mv-duo-open .mv-app:has(> :is(.mv-settings, .mv-compose, .mv-search, .mv-drafts:not(.mv-view))) .mv-viewer__close')).toMatch(/display: none/);
  });

  it('split: a saved view lists in the left third like the inbox, the reader beside it', () => {
    const view = rule('.mv-app--split > .mv-drafts.mv-view');
    expect(view).toMatch(/right: auto/);
    expect(view).toMatch(/width: calc\(100% \/ 3\)/);
    expect(view).toMatch(/--mv-safe-right: 0px/);
    const below = rule('.mv-app--split.mv-app--below > .mv-drafts.mv-view');
    expect(below).toMatch(/width: auto/);
    expect(below).toMatch(/bottom: 60%/);
  });

  it("a title that leads its bar starts where a row's sender does (16pt in), on the Duo", () => {
    expect(rule('.mv-duo :is(.mv-compose__bar, .mv-settings__header)')).toMatch(/padding-inline-start: calc\(var\(--mv-safe-left\) \+ 16px\)/);
    expect(css).toMatch(/padding: 8px calc\(var\(--mv-safe-right\) \+ 16px\) 8px calc\(var\(--mv-safe-left\) \+ 16px\);/);
  });

  it('main.jsx watches for the Duo before the first paint', () => {
    expect(src('main.jsx')).toMatch(/watchDuo\(window, document\.documentElement\)/);
  });
});
