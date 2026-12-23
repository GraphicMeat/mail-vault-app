// @vitest-environment jsdom
// The iPhone Duo (duo.js): told apart by its outer screen, 466pt wide (no other iPhone or iPad
// has it), and open when the window is larger than that screen. On it the root carries `data-fold`
// (`closed` or `open`), `data-rail` and the rail's sizes: every back control moves to the right side and clears the rounded corners, and
// Import from computer sits centered in the right half of the open screen. Other phones and iPads
// keep the back control top left.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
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

  it('the model names the Duo; the size only says open or closed', () => {
    expect(duoState({ width: 466, height: 678 }, { width: 466, height: 644 }, 'iPhone19,4')).toBe('closed');
    expect(duoState({ width: 466, height: 678 }, { width: 867, height: 635 }, 'iPhone19,4')).toBe('open');
    // A screen size the guess does not know, on the Duo by its model.
    expect(duoState({ width: 470, height: 690 }, { width: 470, height: 650 }, 'iPhone19,4')).toBe('closed');
    // Another iPhone whose screen happens to measure 466pt is not a Duo.
    expect(duoState({ width: 466, height: 678 }, { width: 466, height: 644 }, 'iPhone18,2')).toBe(null);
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
    stop = undefined;
    for (const name of ['data-fold', 'data-rail', 'style']) document.documentElement.removeAttribute(name);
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
    const root = document.documentElement;
    expect(root.dataset.fold).toBe('closed');
    win.innerWidth = 867;
    win.innerHeight = 635;
    win.fire();
    expect(root.dataset.fold).toBe('open');
  });

  it('gives the styles the rail and corner sizes, on a foldable only', () => {
    const root = document.documentElement;
    const win = fakeWindow(466, 678);
    stop = watchDuo(win, root);
    expect(root.style.getPropertyValue('--mv-rail')).toBe('84px');
    // Under the whole status cluster, a live activity (Now Playing) included: on the folded
    // phone that cluster reaches about 227pt down (device screenshot, 12-16).
    expect(root.style.getPropertyValue('--mv-rail-top')).toBe('230px');
    expect(root.style.getPropertyValue('--mv-corner')).toBe('16px');
    // The workspace's action strip (fold.css `edge`): narrower than the status rail, its first
    // button (an open email's Back) under the whole cluster too.
    expect(root.style.getPropertyValue('--mv-edge')).toBe('72px');
    expect(root.style.getPropertyValue('--mv-edge-top')).toBe('230px');
    // The camera of the folded screen on its side: 37pt across, 48pt from both edges of its corner.
    expect(root.style.getPropertyValue('--mv-hole')).toBe('72px');
    win.resize(393, 852);
    expect(root.hasAttribute('data-fold')).toBe(false);
    expect(root.hasAttribute('data-rail')).toBe(false);
    for (const name of ['--mv-rail', '--mv-rail-top', '--mv-corner', '--mv-edge', '--mv-edge-top', '--mv-hole']) expect(root.style.getPropertyValue(name)).toBe('');
  });

  it('leaves another phone unmarked', () => {
    stop = watchDuo(fakeWindow(393, 852), document.documentElement);
    expect(document.documentElement.hasAttribute('data-fold')).toBe(false);
  });

  it('keeps the status rail where the clock is: folded upright and open on its side only', () => {
    const win = fakeWindow(466, 678);
    stop = watchDuo(win, document.documentElement);
    const root = document.documentElement;
    expect(root.hasAttribute('data-rail')).toBe(true);
    win.innerWidth = 678;
    win.innerHeight = 432;
    win.fire();
    expect(root.dataset.fold).toBe('closed');
    expect(root.hasAttribute('data-rail')).toBe(false);
    win.innerWidth = 867;
    win.innerHeight = 635;
    win.fire();
    expect(root.hasAttribute('data-rail')).toBe(true);
    // Open and upright iOS lays the clock across the top (safe area 82pt there, none at the right).
    win.innerWidth = 669;
    win.innerHeight = 951;
    win.fire();
    expect(root.dataset.fold).toBe('open');
    expect(root.hasAttribute('data-rail')).toBe(false);
  });

  // Measured on the simulator (iOS 27.3): unfolding, the first resize comes with the page at its new
  // size and the window's numbers still the folded screen's. The next event is not certain, and
  // read as folded the mail list filled the open screen with no reader beside it.
  it.each([
    ['open on its side', [951, 669], [466, 678], 'open', true],
    ['open upright', [669, 951], [678, 466], 'open', false],
    ['folded again', [466, 678], [951, 669], 'closed', true],
  ])('goes by the page when the window still has its old size: %s', (_, page, stale, fold, rail) => {
    const root = document.documentElement;
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => page[0] });
    Object.defineProperty(root, 'clientHeight', { configurable: true, get: () => page[1] });
    try {
      const win = fakeWindow(466, 678);
      [win.innerWidth, win.innerHeight] = stale;
      stop = watchDuo(win, root);
      expect(root.dataset.fold).toBe(fold);
      expect(root.hasAttribute('data-rail')).toBe(rail);
    } finally {
      delete root.clientWidth;
      delete root.clientHeight;
    }
  });

  it('keeps the rail while the keyboard is up: WebKit shortens the window, not the page', () => {
    const root = document.documentElement;
    const height = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
    Object.defineProperty(root, 'clientHeight', { configurable: true, get: () => 678 });
    const win = fakeWindow(466, 678);
    stop = watchDuo(win, root);
    win.innerHeight = 398;
    win.fire();
    expect(root.hasAttribute('data-rail')).toBe(true);
    delete root.clientHeight;
    expect(height).toBeTruthy();
  });
});

const src = (name) => readFileSync(resolve(__dirname, '..', name), 'utf8');

describe('Duo styles', () => {
  it('only duo.js knows the device: styles and hooks read the fold attributes', () => {
    // A device-named class in a stylesheet or a hook is one more place to touch for the next
    // foldable. Built here so this file does not match itself.
    const named = 'mv-' + 'duo';
    const root = resolve(__dirname, '../..');
    const hits = readdirSync(root, { recursive: true })
      .filter((f) => /\.(css|jsx?)$/.test(f) && readFileSync(resolve(root, f), 'utf8').includes(named));
    expect(hits).toEqual([]);
  });

  it('every back control is marked, so the Duo can place it', () => {
    expect(src('icons.jsx')).toMatch(/className=\{`mv-back \$\{className\}`\}[^>]*data-mv-back/);
    expect(src('onboarding/Onboarding.jsx')).toMatch(/data-mv-back[^>]*data-testid="onboarding-back"|data-testid="onboarding-back"[^>]*data-mv-back/);
    expect(src('ImportFromDesktop.jsx').match(/data-mv-back/g)).toHaveLength(2);
  });

  it('the back sits after its bar\'s other controls', () => {
    expect(rule('[data-fold] .mv-back')).toMatch(/order: 99/);
    expect(rule('[data-fold] .mv-back')).toMatch(/margin-inline-start: auto/);
    expect(rule('[data-fold] .mv-viewer__bar > .mv-viewer__back')).toMatch(/margin-inline-start: 0/);
    expect(rule('[data-fold] .mv-add__bar')).toMatch(/justify-content: flex-end/);
  });

  it("folded or open, the back is a pill in the rail under the status cluster, as Mail's actions", () => {
    // :root lifts it over the shared settings rule for icon buttons
    // (`.mv-shared-ui button:has(> svg:only-child)`, 0-2-2), which held Settings' chevron at 46pt.
    expect(css).not.toMatch(/\[data-rail\]/);
    expect(rule(':root[data-fold=open] [data-mv-back]')).toBe('');
    const pill = rule(':root[data-fold] [data-mv-back]');
    expect(pill).toMatch(/width: auto/);
    expect(pill).toMatch(/min-width: 56px/);
    expect(pill).toMatch(/position: fixed/);
    // Under the whole status cluster (duo.js sizes it). One place, folded and open.
    expect(pill).toMatch(/top: calc\(var\(--mv-safe-top\) \+ var\(--mv-rail-top\)\)/);
    expect(pill).toMatch(/right: calc\(\(var\(--mv-rail\) - 56px\) \/ 2\)/);
    expect(pill).toMatch(/border-radius: 999px/);
    expect(rule(':root[data-fold]:not([data-fold=open]) [data-mv-back]')).toBe('');
  });

  it('clears the rounded corners at the top and right', () => {
    // The rail for the status cluster is kept whatever the device reports at the moment, so
    // content never runs under the clock; another phone has neither size, and keeps its insets.
    expect(css).toMatch(/--mv-safe-top: max\(env\(safe-area-inset-top\), var\(--mv-inset-top, 0px\), var\(--mv-corner, 0px\)\);/);
    expect(css).toMatch(/--mv-safe-right: max\(env\(safe-area-inset-right\), var\(--mv-inset-right, 0px\), var\(--mv-rail, 0px\)\);/);
  });

  it('open: setup (the tour, Add account, Import from computer) is centered in the right half', () => {
    expect(rule('[data-fold=open] .mv-add')).toMatch(/margin-inline-start: 50%/);
    expect(rule('[data-fold=open] .mv-add > *')).toMatch(/margin-inline: auto/);
    expect(rule('[data-fold=open] .mv-tour__body, [data-fold=open] .mv-tour__actions')).toMatch(/margin-inline: 50% 0/);
    expect(rule('[data-fold=open] .mv-import-scan')).toMatch(/left: 50%/);
  });

  it("Settings and Help: each row's button sits at the right end of its row, on the Duo only", () => {
    // A stacked settings row (one column on a phone) whose control is a button, a toggle or a group
    // of them: the control goes to the row's end. A select or a text field keeps the full width.
    expect(rule('[data-fold] .mv-shared-ui :is(.setting-row-control, .settings-editor-field-control):not(:has(> :is(select, input, textarea)))')).toMatch(/justify-self: end/);
    expect(rule('[data-fold] .mv-shared-ui :is(.setting-row-control, .settings-editor-field-control) > .flex')).toMatch(/justify-content: flex-end/);
    expect(rule('[data-fold] [data-mv-help] [data-testid] > :last-child')).toMatch(/margin-inline-start: auto/);
    // The drawer's own rows (Settings, Focus, Notes to Self...) stay left aligned, as every other drawer row.
    expect(css).not.toMatch(/\.mv-drawer__footer[^{]*\{[^}]*(justify-content: flex-end|margin-inline-start: auto)/);
    // Nothing of it reaches another phone or an iPad.
    for (const sel of ['.setting-row-control', '.settings-editor-field-control', '[data-mv-help]', '.mv-drawer__footer']) {
      const lines = css.split('\n').filter((l) => l.includes(sel) && /justify|margin-inline-start: auto/.test(l));
      for (const l of lines) expect(l).toMatch(/\[data-fold\]/);
    }
  });

  it('compose is a round pill low in the rail, folded and open; the selection bar stops short of it', () => {
    // 0-4-0 outranks the split layout's placements (`.mv-app--split.mv-app--below > .mv-fab`, 0-3-0).
    const fab = rule(':root[data-fold] .mv-app > .mv-fab');
    expect(fab).toMatch(/right: calc\(\(var\(--mv-rail\) - 56px\) \/ 2\)/);
    expect(fab).toMatch(/bottom: calc\(var\(--mv-safe-bottom\) \+ 16px\)/);
    expect(fab).toMatch(/border-radius: 999px/);
    // Above a docked email (10), under Settings (12) and every layer above.
    expect(fab).toMatch(/z-index: 11/);
    expect(rule(':root[data-fold] .mv-app:has(> :is(.mv-settings, .mv-compose, .mv-search, .mv-drafts:not(.mv-view))) > .mv-fab')).toMatch(/display: none/);
    expect(rule(':root[data-fold] .mv-selbar')).toMatch(/inset-inline-end: calc\(var\(--mv-safe-right\) \+ 12px\)/);
  });

  it("an email's body stops at the rail too", () => {
    expect(rule('[data-fold] .mv-viewer__framebox')).toMatch(/margin-inline-end: var\(--mv-safe-right\)/);
  });

  it("the docked email's close is the rail pill, under any other Back pill, hidden under a layer above it", () => {
    // Any layer's Back (a conversation, the chat view's person, the explorer's folder) takes the
    // close's spot, so the close drops under it: never two pills on one place.
    expect(rule(':root[data-fold] .mv-app:has([data-mv-back]:not(.mv-viewer__close)) .mv-viewer__close[data-mv-back]')).toMatch(/top: calc\(var\(--mv-safe-top\) \+ var\(--mv-rail-top\) \+ 52px\)/);
    expect(rule(':root[data-fold] .mv-app:has(> :is(.mv-settings, .mv-compose, .mv-search, .mv-drafts:not(.mv-view))) .mv-viewer__close')).toMatch(/display: none/);
  });

  it('split: a saved view lists in the left third like the inbox, the reader beside it', () => {
    const view = rule('.mv-app--split > .mv-drafts.mv-view');
    expect(view).toMatch(/right: auto/);
    expect(view).toMatch(/width: calc\(100% \/ 3\)/);
    expect(view).toMatch(/--mv-safe-right: 0px/);
    const below = rule('.mv-app--split.mv-app--below > .mv-drafts.mv-view');
    expect(below).toMatch(/width: auto/);
    expect(below).toMatch(/bottom: 60%/);
    // On the Duo the view lists above the docked email (10), so its Back pill shows in the rail.
    expect(rule(':root[data-fold] .mv-app--split > .mv-drafts.mv-view')).toMatch(/z-index: 11/);
  });

  it('split: a conversation lists in the left third like the inbox, the empty reader beside it, its Back in the rail', () => {
    const thread = rule('.mv-app--split > .mv-thread');
    expect(thread).toMatch(/right: auto/);
    expect(thread).toMatch(/width: calc\(100% \/ 3\)/);
    expect(thread).toMatch(/--mv-safe-right: 0px/);
    const below = rule('.mv-app--split.mv-app--below > .mv-thread');
    expect(below).toMatch(/width: auto/);
    expect(below).toMatch(/bottom: 60%/);
    expect(css).toMatch(/\[dir="rtl"\] \.mv-app--split > \.mv-thread \{[^}]*left: auto/);
    // On the Duo it lists above the docked email or the empty reader (10), so its Back pill shows.
    expect(rule(':root[data-fold] .mv-app--split > .mv-thread')).toMatch(/z-index: 11/);
  });

  it('a sheet or the drawer hides the rail pills of the screens under it', () => {
    // A pill of the screen under it (compose's Back under its From sheet, a docked email's close)
    // floats over the sheet: a tap meant to close the sheet would leave the screen.
    expect(rule(':root[data-fold]:has(.mv-overlay) [data-mv-back]:not(.mv-overlay [data-mv-back])')).toMatch(/display: none/);
  });

  it("a title that leads its bar starts where a row's sender does (16pt in), on the Duo", () => {
    expect(rule('[data-fold] :is(.mv-compose__bar, .mv-settings__header)')).toMatch(/padding-inline-start: calc\(var\(--mv-safe-left\) \+ 16px\)/);
    expect(css).toMatch(/padding: 8px calc\(var\(--mv-safe-right\) \+ 16px\) 8px calc\(var\(--mv-safe-left\) \+ 16px\);/);
  });

  it('main.jsx watches for the Duo before the first paint', () => {
    expect(src('main.jsx')).toMatch(/watchDuo\(window, document\.documentElement\)/);
  });
});

describe('workspace action strip (fold slots)', () => {
  const ui = (name) => readFileSync(resolve(__dirname, '../../ui', name), 'utf8');
  const fold = readFileSync(resolve(__dirname, '../../styles/fold.css'), 'utf8');
  const selectors = (sheet) => [...sheet.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)]
    .map((m) => m[1].trim()).filter((sel) => sel && !sel.startsWith('@'));

  it('the bar styles only itself: no fold rule beside a component, nothing a plain phone can match', () => {
    for (const name of readdirSync(resolve(__dirname, '../../ui/mail')).filter((f) => f.endsWith('.css'))) {
      expect(ui('mail/' + name), name).not.toMatch(/\[data-(fold|rail)[\]=]/);
    }
    for (const sel of selectors(ui('mail/duo.css')).flatMap((s) => s.split(','))) expect(sel, sel).toMatch(/\.duo-/);
  });

  it('each element the foldable places marks itself with a slot that fold.css places', () => {
    const marks = {
      strip: ui('mail/DuoBar.jsx'), edge: ui('mail/DuoBar.jsx'), lead: ui('mail/DuoBar.jsx'),
      'lead-bar': readFileSync(resolve(__dirname, '../../components/EmailList.jsx'), 'utf8'),
      bar: ui('mail/Reader.jsx'),
      tools: readFileSync(resolve(__dirname, '../../components/email/EmailActionBar.jsx'), 'utf8'),
      pane: readFileSync(resolve(__dirname, '../../App.jsx'), 'utf8'),
      sheet: ui('mail/Sheet.jsx'),
    };
    for (const [slot, source] of Object.entries(marks)) {
      expect(source, slot).toContain(`data-fold-slot="${slot}"`);
      expect(fold, slot).toMatch(new RegExp(`\\[data-fold-slot=${slot}\\]`));
    }
    expect(readFileSync(resolve(__dirname, '../../components/ui/ToastDock.jsx'), 'utf8')).toMatch(/data-fold-slot=\{`toasts-\$\{edge\}`\}/);
    expect(fold).toMatch(/\[data-fold-slot\^=toasts\]/);
  });

  // The status cluster lies over the right end of whatever covers the screen, folded or open.
  it('every layer over the page marks itself a sheet, and one rule keeps them all clear of the clock', () => {
    const root = resolve(__dirname, '../..');
    for (const [file, layers] of [
      ['ui/mail/Sheet.jsx', 1], ['ui/workspace/BottomSheet.jsx', 1],
      ['ui/aria/panels.jsx', 1], ['components/ui/Dialog.jsx', 1],
    ]) expect(readFileSync(resolve(root, file), 'utf8').match(/data-fold-slot=("sheet"|\{(sheet \? 'sheet'|foldSlot))/g), file).toHaveLength(layers);
    // A new bottom sheet built on the shared class cannot forget it.
    for (const file of readdirSync(root, { recursive: true }).filter((f) => /\.jsx$/.test(f) && !f.includes('__tests__'))) {
      for (const tag of readFileSync(resolve(root, file), 'utf8').match(/<\w+[^>]*className="filter-sheet"[^>]*>/g) || []) expect(tag, file).toContain('data-fold-slot="sheet"');
    }
    expect(fold).toMatch(/:root\[data-rail\] \{[^}]*--fold-clear: max\(var\(--mv-rail\), var\(--safe-right, env\(safe-area-inset-right, 0px\)\)\)/);
    expect(fold).toMatch(/:root\[data-rail\] \[data-fold-slot=sheet\] \{[^}]*padding-right: var\(--fold-clear\)/);
  });

  it('sizes the strip from the device profile and gates it on the fold, not on the desk build', () => {
    expect(fold).toMatch(/:root\[data-fold\] \{[^}]*--fold-edge: max\(var\(--mv-edge\), var\(--safe-right, env\(safe-area-inset-right, 0px\)\)\)/);
    expect(fold).toMatch(/:root\[data-fold\]\[data-rail\] \[data-fold-slot=edge\] \{[^}]*top: var\(--mv-edge-top\)/);
    expect(fold).not.toMatch(/data-desk/);
  });
});

// Only the browser preview's frame sets --safe-*; on a device they are unset and the system's own
// inset is the value. A plain 0px there drew the strip 72pt wide on a screen that keeps 84pt clear.
it('a safe area falls back to the one the system reports, never to nothing', () => {
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((f) => {
    const path = resolve(dir, f.name);
    return f.isDirectory() ? files(path) : path.endsWith('.css') ? [path] : [];
  });
  const bare = files(resolve(__dirname, '../..')).flatMap((path) => (
    (readFileSync(path, 'utf8').match(/var\(--safe-(?:top|right|bottom|left)(?:,\s*0(?:px)?)?\)/g) || []).map((use) => `${path.split('/src/')[1]}: ${use}`)));
  expect(bare).toEqual([]);
});

describe('drawer rows', () => {
  it("the selection and the press are rounded and inset, as desktop's sidebar rows", () => {
    const tint = rule('.mv-drawer .mv-folder--active::before');
    expect(tint).toMatch(/border-radius: 8px/);
    expect(tint).toMatch(/inset: 0 8px/);
    expect(tint).toMatch(/color-mix\(in srgb, var\(--mail-accent\) 10%, transparent\)/);
    expect(rule('.mv-drawer :is(.mv-folder, .mv-group):active::before')).toMatch(/border-radius: 8px/);
    // A selected group or account is one rounded row, inset as a folder's tint.
    expect(rule('.mv-group-item--active')).toMatch(/border-radius: 8px/);
    expect(rule('.mv-group-item--split')).toMatch(/margin-inline: 8px/);
    expect(rule('.mv-acct')).toMatch(/border-radius: 8px/);
    expect(rule('.mv-drawer__accounts :is(.mv-acct, .mv-sheet__add)')).toMatch(/margin-inline: 8px/);
    // The square fills give way to the rounded one.
    expect(rule('.mv-drawer :is(.mv-folder--active, .mv-folder:active, .mv-group:active)')).toMatch(/background: none/);
  });
});

describe('reader tools', () => {
  it("a tool wears its action's colour, muted when it has none", () => {
    expect(rule('.mv-tool')).toMatch(/color: var\(--quick-action-color, var\(--mail-text-muted\)\)/);
  });
});

describe('list header', () => {
  it('the line under the title (account, "Checking N accounts") runs the whole header width, under the tools too', () => {
    expect(rule('.mv-header')).toMatch(/flex-wrap: wrap/);
    const sub = rule('.mv-header > .mv-header__sub');
    expect(sub).toMatch(/flex-basis: 100%/);
    // It starts where the title does, past the menu button.
    expect(sub).toMatch(/padding-inline-start: 48px/);
  });
});

describe('search filters sheet', () => {
  it("the date fields fit their column: WebKit's date input keeps no intrinsic width", () => {
    const date = rule('.mv-search__filter-fields input[type="date"]');
    expect(date).toMatch(/min-width: 0/);
    expect(date).toMatch(/-webkit-appearance: none/);
    expect(date).toMatch(/box-sizing: border-box/);
  });
});
