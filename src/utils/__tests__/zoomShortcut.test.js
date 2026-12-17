// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn(() => Promise.resolve());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const listeners = {};
const unlisten = vi.fn();
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    listen: vi.fn((name, cb) => { listeners[name] = cb; return Promise.resolve(unlisten); }),
  }),
}));

const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

async function load(userAgent) {
  vi.resetModules();
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
  window.__TAURI__ = {};
  return (await import('../zoomShortcut')).watchZoomShortcut;
}
async function loadModule(userAgent) {
  await load(userAgent);
  return import('../zoomShortcut');
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const press = (init) => {
  const event = new KeyboardEvent('keydown', { cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
};

let stop = () => {};
afterEach(() => { stop(); stop = () => {}; delete window.__TAURI__; invoke.mockClear(); });

describe('zoom shortcut (Windows and Linux: no menu accelerators there)', () => {
  for (const [name, ua] of [['Windows', WINDOWS], ['Linux', LINUX]]) {
    it(`${name}: Ctrl+= / Ctrl++ zoom in, Ctrl+- out, Ctrl+0 back to the Settings size`, async () => {
      stop = (await load(ua))();
      expect(press({ key: '=', ctrlKey: true }).defaultPrevented).toBe(true);
      press({ key: '+', ctrlKey: true, shiftKey: true });
      press({ key: '-', ctrlKey: true });
      press({ key: '0', ctrlKey: true });
      await flush();
      expect(invoke.mock.calls).toEqual([
        ['zoom_window', { step: 'in' }],
        ['zoom_window', { step: 'in' }],
        ['zoom_window', { step: 'out' }],
        ['zoom_window', { step: 'reset' }],
      ]);
    });
  }

  it('leaves other keys and modifiers alone', async () => {
    stop = (await load(LINUX))();
    expect(press({ key: '=' }).defaultPrevented).toBe(false);
    press({ key: '-', ctrlKey: true, altKey: true });
    press({ key: '0', metaKey: true });
    press({ key: 'q', ctrlKey: true });
    await flush();
    expect(invoke).not.toHaveBeenCalled();
    press({ key: '=', ctrlKey: true });
    expect(invoke.mock.calls).toEqual([['zoom_window', { step: 'in' }]]);
  });

  it('does nothing on macOS, where View > Zoom In/Out owns Cmd+= and Cmd+-', async () => {
    stop = (await load(MAC))();
    press({ key: '=', metaKey: true });
    press({ key: '=', ctrlKey: true });
    await flush();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'zoom_window')).toEqual([]);
  });

  it('macOS: a fresh page drops a capture its previous load left behind (reload with the preview open)', async () => {
    stop = (await load(MAC))();
    await flush();
    expect(invoke.mock.calls).toEqual([['set_zoom_capture', { on: false }]]);
  });
});

describe('captureZoomKeys (attachment preview zooms its own content)', () => {
  for (const [name, ua] of [['Windows', WINDOWS], ['Linux', LINUX]]) {
    it(`${name}: Ctrl+= / - / 0 reach the capturing viewer, not the window`, async () => {
      const mod = await loadModule(ua);
      const stopWatch = mod.watchZoomShortcut();
      const steps = [];
      const release = mod.captureZoomKeys((step) => steps.push(step));
      expect(press({ key: '=', ctrlKey: true }).defaultPrevented).toBe(true);
      press({ key: '-', ctrlKey: true });
      press({ key: '0', ctrlKey: true });
      await flush();
      expect(steps).toEqual(['in', 'out', 'reset']);
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'zoom_window')).toEqual([]);
      release();
      press({ key: '=', ctrlKey: true });
      await flush();
      expect(steps).toEqual(['in', 'out', 'reset']);
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'zoom_window')).toEqual([['zoom_window', { step: 'in' }]]);
      stopWatch();
    });
  }

  it('macOS: asks the shell to route View > Zoom to the page, and hands the step to the viewer', async () => {
    const mod = await loadModule(MAC);
    const steps = [];
    const release = mod.captureZoomKeys((step) => steps.push(step));
    await flush();
    expect(invoke).toHaveBeenCalledWith('set_zoom_capture', { on: true });
    listeners['zoom-capture']({ payload: 'in' });
    listeners['zoom-capture']({ payload: 'reset' });
    expect(steps).toEqual(['in', 'reset']);
    release();
    await flush();
    expect(invoke).toHaveBeenLastCalledWith('set_zoom_capture', { on: false });
    expect(unlisten).toHaveBeenCalled();
  });

  it('outside Tauri (browser demo): Cmd or Ctrl keys reach the viewer', async () => {
    vi.resetModules();
    delete window.__TAURI__;
    const mod = await import('../zoomShortcut');
    const steps = [];
    const release = mod.captureZoomKeys((step) => steps.push(step));
    expect(press({ key: '=', metaKey: true }).defaultPrevented).toBe(true);
    press({ key: '-', ctrlKey: true });
    expect(steps).toEqual(['in', 'out']);
    release();
    press({ key: '=', metaKey: true });
    expect(steps).toEqual(['in', 'out']);
  });
});
