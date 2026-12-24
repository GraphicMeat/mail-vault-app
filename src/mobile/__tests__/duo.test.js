// @vitest-environment jsdom
// The iPhone Duo (duo.js): told apart by its outer screen, 466pt wide (no other iPhone or iPad
// has it), and open when the window is larger than that screen. On it the root carries `data-fold`
// (`closed` or `open`), `data-rail` and the rail's sizes, which src/styles/fold.css places the
// marked elements by. Other phones and iPads carry none.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { duoState, watchDuo } from '../duo.js';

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

  it('phone.js watches for the Duo before the first paint', () => {
    expect(readFileSync(resolve(__dirname, '../../preview/phone.js'), 'utf8')).toMatch(/watchDuo\(window, document\.documentElement\)/);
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
