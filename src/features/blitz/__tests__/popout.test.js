import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openBlitzWindow, installWindowDocCleanup, READY_TIMEOUT_MS } from '../surfaces/popout';

describe('openBlitzWindow', () => {
  it('opens the original window and hands it the body on its ready event', async () => {
    let handler; const stop = vi.fn();
    const deps = {
      uuid: () => 'tok-1',
      listen: vi.fn(async (_name, fn) => { handler = fn; return stop; }),
      emitTo: vi.fn(async () => {}),
      invoke: vi.fn(async () => 'original-4'),
      setTimer: () => 'timer', clearTimer: vi.fn(),
    };
    const label = await openBlitzWindow({ html: '<p>B</p>', dark: true, title: 'Hi' }, deps);
    expect(label).toBe('original-4');
    expect(deps.invoke).toHaveBeenCalledWith('open_auxiliary_window', { kind: 'original', token: 'tok-1' });
    await handler({ payload: { token: 'other', label: 'original-9' } });
    expect(deps.emitTo).not.toHaveBeenCalled();
    await handler({ payload: { token: 'tok-1', label: 'original-4' } });
    expect(deps.emitTo).toHaveBeenCalledWith('original-4', 'original-message-payload', { token: 'tok-1', html: '<p>B</p>', dark: true, title: 'Hi', surface: 'popout' });
    expect(stop).toHaveBeenCalled();
  });

  it('a window that never says ready stops listening after the timeout, not before', async () => {
    const stop = vi.fn(); let fire; const clearTimer = vi.fn();
    const deps = {
      uuid: () => 't', listen: vi.fn(async () => stop), emitTo: vi.fn(),
      invoke: vi.fn(async () => 'original-2'),
      setTimer: vi.fn((fn, ms) => { fire = fn; return { ms }; }), clearTimer,
    };
    await openBlitzWindow({ html: '<p>x</p>', dark: false, title: 'T' }, deps);
    expect(deps.setTimer).toHaveBeenCalledWith(expect.any(Function), READY_TIMEOUT_MS);
    expect(READY_TIMEOUT_MS).toBe(10_000);
    expect(stop).not.toHaveBeenCalled();
    fire();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a ready event clears the timeout', async () => {
    let handler; const stop = vi.fn(); const clearTimer = vi.fn();
    const deps = {
      uuid: () => 't', listen: vi.fn(async (_n, fn) => { handler = fn; return stop; }), emitTo: vi.fn(async () => {}),
      invoke: vi.fn(async () => 'original-2'), setTimer: vi.fn(() => 'timer'), clearTimer,
    };
    await openBlitzWindow({ html: '', dark: false, title: '' }, deps);
    await handler({ payload: { token: 't', label: 'original-2' } });
    expect(clearTimer).toHaveBeenCalledWith('timer');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a window that is gone when the payload is sent does not raise from the ready handler', async () => {
    let handler; const stop = vi.fn();
    const deps = {
      uuid: () => 't', listen: vi.fn(async (_n, fn) => { handler = fn; return stop; }), emitTo: vi.fn(async () => { throw new Error('window closed'); }),
      invoke: vi.fn(async () => 'original-2'), setTimer: vi.fn(() => 'timer'), clearTimer: vi.fn(),
    };
    await openBlitzWindow({ html: '', dark: false, title: '' }, deps);
    await expect(handler({ payload: { token: 't', label: 'original-2' } })).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a window that fails to open stops listening and rethrows', async () => {
    const stop = vi.fn();
    const deps = { uuid: () => 't', listen: vi.fn(async () => stop), emitTo: vi.fn(), invoke: vi.fn(async () => { throw new Error('nope'); }), setTimer: () => 'timer', clearTimer: vi.fn() };
    await expect(openBlitzWindow({ html: '', dark: false, title: '' }, deps)).rejects.toThrow('nope');
    expect(stop).toHaveBeenCalled();
  });
});

describe('installWindowDocCleanup (Review Focus 5, F21)', () => {
  it('holds the close until the docs closed, then lets it go on', async () => {
    let onClose;
    const win = { onCloseRequested: vi.fn(async (fn) => { onClose = fn; return () => {}; }) };
    let finish;
    const registry = { closeAll: vi.fn(() => new Promise((r) => { finish = r; })) };
    await installWindowDocCleanup(registry, { win });
    const calls = [];
    const event = { preventDefault: vi.fn(() => calls.push('prevent')) };
    win.destroy = vi.fn(async () => { calls.push('destroy'); });
    const pending = onClose(event);
    await vi.waitFor(() => expect(registry.closeAll).toHaveBeenCalled());
    expect(registry.closeAll).toHaveBeenCalledWith({ waitMs: 1000 });
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(win.destroy).not.toHaveBeenCalled();
    finish(3);
    await pending;
    expect(win.destroy).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['prevent', 'destroy']);
  });

  // A body that takes over a second to open stayed in the render worker for good, which then never idled out.
  it('hides the window at once and gives a body that opens slowly the time to land', async () => {
    let onClose;
    const calls = [];
    const win = { onCloseRequested: vi.fn(async (fn) => { onClose = fn; return () => {}; }),
      hide: vi.fn(async () => { calls.push('hide'); }), destroy: vi.fn(async () => { calls.push('destroy'); }) };
    const registry = { closeAll: vi.fn(async () => { calls.push('closeAll'); return 1; }) };
    await installWindowDocCleanup(registry, { win });
    await onClose({ preventDefault: vi.fn() });
    expect(calls).toEqual(['hide', 'closeAll', 'destroy']);
    expect(registry.closeAll).toHaveBeenCalledWith({ waitMs: 10_000 });
  });

  it('a window that cannot hide is not held on screen for that long', async () => {
    let onClose;
    const win = { onCloseRequested: vi.fn(async (fn) => { onClose = fn; return () => {}; }),
      hide: vi.fn(async () => { throw new Error('denied'); }), destroy: vi.fn(async () => {}) };
    const registry = { closeAll: vi.fn(async () => 1) };
    await installWindowDocCleanup(registry, { win });
    await onClose({ preventDefault: vi.fn() });
    expect(registry.closeAll).toHaveBeenCalledWith({ waitMs: 1000 });
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });

  it('may hide its own window', () => {
    const { windows, permissions } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../src-tauri/capabilities/default.json'), 'utf8'));
    expect(windows).toContain('original-*');
    expect(permissions).toContain('core:window:allow-hide');
  });

  it('still destroys the window when the cleanup throws', async () => {
    let onClose;
    const win = { onCloseRequested: vi.fn(async (fn) => { onClose = fn; return () => {}; }), destroy: vi.fn(async () => {}) };
    const registry = { closeAll: vi.fn(async () => { throw new Error('boom'); }) };
    await installWindowDocCleanup(registry, { win });
    await onClose({ preventDefault: vi.fn() });
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });

  it('a second close request during the cleanup does not destroy twice', async () => {
    let onClose; let finish;
    const win = { onCloseRequested: vi.fn(async (fn) => { onClose = fn; return () => {}; }), destroy: vi.fn(async () => {}) };
    const registry = { closeAll: vi.fn(() => new Promise((r) => { finish = r; })) };
    await installWindowDocCleanup(registry, { win });
    const a = onClose({ preventDefault: vi.fn() });
    const b = onClose({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    finish(0);
    await Promise.all([a, b]);
    expect(win.destroy).toHaveBeenCalledTimes(1);
    expect(registry.closeAll).toHaveBeenCalledTimes(1);
  });

  it('a destroy that rejects does not swallow the next close request', async () => {
    let onClose;
    const win = { onCloseRequested: vi.fn(async (fn) => { onClose = fn; return () => {}; }), destroy: vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined) };
    const registry = { closeAll: vi.fn(async () => 0) };
    await installWindowDocCleanup(registry, { win });
    await onClose({ preventDefault: vi.fn() });
    await onClose({ preventDefault: vi.fn() });
    expect(win.destroy).toHaveBeenCalledTimes(2);
  });
});
