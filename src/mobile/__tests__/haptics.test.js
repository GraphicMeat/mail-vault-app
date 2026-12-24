// @vitest-environment jsdom
// The haptics seam: the official haptics plugin's commands through the global bridge, fire and
// forget. No shell (web, tests) is a no-op, and nothing ever throws or rejects into a caller.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { haptic, watchTapHaptics } from '../haptics.js';

let invoke;
beforeEach(() => {
  invoke = vi.fn(async () => undefined);
  window.__TAURI__ = { core: { invoke } };
});
afterEach(() => {
  delete window.__TAURI__;
  document.body.innerHTML = '';
});

describe('haptic', () => {
  it('selection calls the plugin with no arguments', () => {
    haptic.selection();
    expect(invoke).toHaveBeenCalledWith('plugin:haptics|selection_feedback');
  });

  it('impact passes its style, and an unknown style falls back to light', () => {
    haptic.impact('medium');
    haptic.impact('heavy');
    haptic.impact('nonsense');
    haptic.impact();
    expect(invoke.mock.calls).toEqual([
      ['plugin:haptics|impact_feedback', { style: 'medium' }],
      ['plugin:haptics|impact_feedback', { style: 'heavy' }],
      ['plugin:haptics|impact_feedback', { style: 'light' }],
      ['plugin:haptics|impact_feedback', { style: 'light' }],
    ]);
  });

  it('notify passes its type, and an unknown type falls back to success', () => {
    haptic.notify('error');
    haptic.notify('warning');
    haptic.notify('whatever');
    expect(invoke.mock.calls).toEqual([
      ['plugin:haptics|notification_feedback', { type: 'error' }],
      ['plugin:haptics|notification_feedback', { type: 'warning' }],
      ['plugin:haptics|notification_feedback', { type: 'success' }],
    ]);
  });

  it('returns nothing, so no caller can await it', () => {
    expect(haptic.selection()).toBeUndefined();
    expect(haptic.impact('light')).toBeUndefined();
    expect(haptic.notify('success')).toBeUndefined();
  });

  it('is a no-op without the shell', () => {
    delete window.__TAURI__;
    expect(() => { haptic.selection(); haptic.impact('light'); haptic.notify('error'); }).not.toThrow();
  });

  it('never throws or rejects when the plugin fails', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    invoke.mockRejectedValue(new Error('no haptics engine'));
    expect(() => haptic.selection()).not.toThrow();
    invoke.mockImplementation(() => { throw new Error('sync boom'); });
    expect(() => haptic.impact('heavy')).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

// The tick runs after the tap's own handlers (a timeout), so a control that already gave its own
// feedback (an impact, a notify, a selection) is not ticked twice.
const settle = () => new Promise((r) => setTimeout(r, 5));
const ticks = () => invoke.mock.calls.filter(([cmd]) => cmd === 'plugin:haptics|selection_feedback').length;

describe('watchTapHaptics', () => {
  let stop;
  afterEach(() => stop?.());

  it('ticks once for a tap on a button, and for nothing that is not a control', async () => {
    stop = watchTapHaptics();
    document.body.innerHTML = '<button id="b">x</button><div id="d">plain</div>';
    document.getElementById('b').click();
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('plugin:haptics|selection_feedback');
    document.getElementById('d').click();
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('ticks for a link and for every control role', async () => {
    stop = watchTapHaptics();
    const roles = ['button', 'switch', 'tab', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'option', 'checkbox', 'radio'];
    document.body.innerHTML = `<a href="#x" id="a">link</a><a id="bare">no href</a>${roles.map((r) => `<div role="${r}" id="r-${r}"></div>`).join('')}`;
    document.getElementById('a').click();
    await settle();
    expect(ticks()).toBe(1);
    document.getElementById('bare').click();
    await settle();
    expect(ticks()).toBe(1);
    // One tap at a time, as a finger does.
    for (const r of roles) {
      document.getElementById(`r-${r}`).click();
      await settle();
    }
    expect(ticks()).toBe(1 + roles.length);
  });

  it('ticks once for a tap on a span nested inside a button', async () => {
    stop = watchTapHaptics();
    document.body.innerHTML = '<button id="b"><span><i id="in">icon</i></span></button>';
    document.getElementById('in').click();
    await settle();
    expect(ticks()).toBe(1);
  });

  it('skips a disabled or aria-disabled control', async () => {
    stop = watchTapHaptics();
    document.body.innerHTML = '<div role="button" aria-disabled="true" id="t"><span id="tin">x</span></div><button role="switch" aria-disabled="true" id="s"></button><fieldset disabled><button id="f">x</button></fieldset>';
    document.getElementById('tin').click();
    document.getElementById('s').click();
    // A disabled <button> gets no click at all; dispatch one anyway to prove the guard.
    const btn = document.createElement('button');
    btn.disabled = true;
    document.body.appendChild(btn);
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    document.getElementById('f').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('never doubles a control that gives its own feedback', async () => {
    stop = watchTapHaptics();
    document.body.innerHTML = '<button id="undo">Undo</button><button id="pick">Pick</button>';
    document.getElementById('undo').addEventListener('click', () => haptic.impact('light'));
    document.getElementById('pick').addEventListener('click', () => haptic.selection());
    document.getElementById('undo').click();
    await settle();
    document.getElementById('pick').click();
    await settle();
    expect(invoke.mock.calls).toEqual([
      ['plugin:haptics|impact_feedback', { style: 'light' }],
      ['plugin:haptics|selection_feedback'],
    ]);
  });

  it('keeps switches ticking, and stops when told', async () => {
    stop = watchTapHaptics();
    document.body.innerHTML = '<button role="switch" aria-checked="false" id="s"><i id="in"></i></button>';
    document.getElementById('in').click();
    await settle();
    expect(ticks()).toBe(1);
    stop();
    stop = null;
    document.getElementById('s').click();
    await settle();
    expect(ticks()).toBe(1);
  });
});

describe('phone.js', () => {
  it('ticks every tap from the first paint', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const main = readFileSync(resolve(__dirname, '../../preview/phone.js'), 'utf8');
    expect(main).toMatch(/watchTapHaptics\(\);/);
    expect(main).not.toMatch(/watchSwitchHaptics/);
  });
});
