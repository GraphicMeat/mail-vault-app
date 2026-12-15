// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn(() => Promise.resolve());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

async function load(userAgent) {
  vi.resetModules();
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
  window.__TAURI__ = {};
  return (await import('../zoomShortcut')).watchZoomShortcut;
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
    expect(invoke).not.toHaveBeenCalled();
  });
});
