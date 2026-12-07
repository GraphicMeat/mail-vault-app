/**
 * Tauri merges tauri.windows.conf.json over tauri.conf.json with JSON Merge
 * Patch, which REPLACES arrays: the Windows file carries a full copy of the
 * main window. It may differ in size and frame only, or a later edit to the
 * main config silently stops reaching Windows.
 *
 * The frame: on Windows the app draws its own title bar (WindowCaption), so
 * the native one is off. macOS keeps decorations and floats its traffic
 * lights over the sidebar's top row (titleBarStyle Overlay), which needs the
 * drag and maximize permissions the native bar used to provide.
 *
 * The size is smaller so the window opens above the taskbar on a 1920x1080
 * screen at the 150% scaling Windows picks for most such panels: 1280 x 720
 * logical, minus a 48px taskbar, leaves a 1280 x 672 work area. Higher
 * scaling is handled at startup by fit_main_window_to_work_area in main.rs.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const main = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).app.windows;
const win = JSON.parse(readFileSync('src-tauri/tauri.windows.conf.json', 'utf8')).app.windows;

const WORK_AREA_1080P_150 = { width: 1280, height: 672 };

describe('Windows main window config', () => {
  it('is the main window, differing only in size and frame', () => {
    expect(win).toHaveLength(main.length);
    expect({ ...win[0], width: main[0].width, height: main[0].height, decorations: main[0].decorations }).toEqual(main[0]);
  });

  it('draws its own title bar on Windows and overlays the macOS one', () => {
    expect(win[0].decorations).toBe(false);
    expect(main[0].decorations).toBe(true);
    expect(main[0].titleBarStyle).toBe('Overlay');
    expect(main[0].trafficLightPosition).toEqual({ x: 16, y: 30 });
    const perms = JSON.parse(readFileSync('src-tauri/capabilities/default.json', 'utf8')).permissions;
    for (const p of ['core:window:allow-start-dragging', 'core:window:allow-internal-toggle-maximize',
      'core:window:allow-minimize', 'core:window:allow-toggle-maximize']) expect(perms).toContain(p);
  });

  it('fits a 1080p screen at 150% scaling, above the taskbar', () => {
    expect(win[0].width).toBeLessThanOrEqual(WORK_AREA_1080P_150.width);
    expect(win[0].height).toBeLessThanOrEqual(WORK_AREA_1080P_150.height);
  });

  it('opens no smaller than its minimum size', () => {
    expect(win[0].width).toBeGreaterThanOrEqual(win[0].minWidth);
    expect(win[0].height).toBeGreaterThanOrEqual(win[0].minHeight);
  });
});

/**
 * Compose, Settings, Original and Export windows follow the main window's
 * frame: on macOS the traffic lights float over the window's own header
 * (Overlay, title hidden), on Windows WindowCaption draws the title bar.
 * Their headers are drag regions, which only move a window whose capability
 * grants the drag and caption permissions; a missing one fails silently.
 */
describe('pop-out window frame', () => {
  const FRAME_PERMS = ['core:window:allow-start-dragging', 'core:window:allow-internal-toggle-maximize',
    'core:window:allow-minimize', 'core:window:allow-toggle-maximize'];

  it('grants every pop-out window the drag and caption permissions', () => {
    const compose = JSON.parse(readFileSync('src-tauri/capabilities/compose.json', 'utf8'));
    const main = JSON.parse(readFileSync('src-tauri/capabilities/default.json', 'utf8'));
    for (const p of FRAME_PERMS) expect(compose.permissions).toContain(p);
    for (const p of FRAME_PERMS) expect(main.permissions).toContain(p);
    expect(main.windows).toEqual(expect.arrayContaining(['settings-*', 'original-*', 'export-*']));
  });

  it('builds compose and auxiliary windows without a native title bar', () => {
    const src = readFileSync('src-tauri/src/app_windows.rs', 'utf8');
    for (const name of ['open_compose_window', 'open_auxiliary_window']) {
      const start = src.indexOf(`fn ${name}(`);
      expect(start).toBeGreaterThan(-1);
      const body = src.slice(start, src.indexOf('\n}\n', start));
      expect(body).toMatch(/frameless_window\(/);
    }
    const helper = src.slice(src.indexOf('fn frameless_window'));
    expect(helper).toMatch(/TitleBarStyle::Overlay/);
    expect(helper).toMatch(/hidden_title\(true\)/);
    expect(helper).toMatch(/traffic_light_position/);
    expect(helper).toMatch(/#\[cfg\(windows\)\][^;]*decorations\(false\)/);
  });
});
