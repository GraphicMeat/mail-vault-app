// @vitest-environment jsdom
// The iPhone Duo (duo.js): told apart by its screens, the closed one 466pt wide and the open one
// 951x669pt; no other iPhone or iPad has either. On it the root carries `mv-duo` (and `mv-duo-open`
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
  it('the open Duo, either way round', () => {
    expect(duoState({ width: 951, height: 669 })).toBe('open');
    expect(duoState({ width: 669, height: 951 })).toBe('open');
  });

  it('the closed Duo, upright or on its side', () => {
    expect(duoState({ width: 466, height: 1010 })).toBe('closed');
    expect(duoState({ width: 1010, height: 466 })).toBe('closed');
  });

  it('every other iPhone and iPad is not a Duo', () => {
    for (const [width, height] of [[375, 667], [393, 852], [402, 874], [430, 932], [440, 956], [744, 1133], [820, 1180], [1024, 1366], [0, 0]]) {
      expect(duoState({ width, height })).toBe(null);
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
      resize(w, h) {
        this.screen = { width: w, height: h };
        this.innerWidth = w;
        this.innerHeight = h;
        listeners.forEach((fn) => fn());
      },
    };
  };

  it('marks the root and follows a fold', () => {
    const win = fakeWindow(466, 1010);
    stop = watchDuo(win, document.documentElement);
    const root = document.documentElement.classList;
    expect(root.contains('mv-duo')).toBe(true);
    expect(root.contains('mv-duo-open')).toBe(false);
    win.resize(951, 669);
    expect(root.contains('mv-duo')).toBe(true);
    expect(root.contains('mv-duo-open')).toBe(true);
  });

  it('leaves another phone unmarked', () => {
    stop = watchDuo(fakeWindow(393, 852), document.documentElement);
    expect(document.documentElement.classList.contains('mv-duo')).toBe(false);
  });
});

describe('Duo styles', () => {
  it('every back control sits on the right side', () => {
    expect(rule('.mv-duo .mv-back')).toMatch(/order: 99/);
    expect(rule('.mv-duo .mv-add__bar')).toMatch(/justify-content: flex-end/);
  });

  it('clears the rounded corners at the top and right', () => {
    expect(rule(':root.mv-duo')).toMatch(/--mv-safe-top: max\(env\(safe-area-inset-top\), var\(--mv-inset-top, 0px\), \d+px\)/);
    expect(rule(':root.mv-duo')).toMatch(/--mv-safe-right: max\(env\(safe-area-inset-right\), var\(--mv-inset-right, 0px\), \d+px\)/);
  });

  it('centers Import from computer in the right half of the open Duo', () => {
    expect(rule('.mv-duo-open .mv-import')).toMatch(/margin-inline-start: 50%/);
    expect(rule('.mv-duo-open .mv-import > *')).toMatch(/margin-inline: auto/);
    expect(rule('.mv-duo-open .mv-import-scan')).toMatch(/left: 50%/);
  });

  it('main.jsx watches for the Duo before the first paint', () => {
    const main = readFileSync(resolve(__dirname, '../main.jsx'), 'utf8');
    expect(main).toMatch(/watchDuo\(window, document\.documentElement\)/);
  });
});
