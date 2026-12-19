// @vitest-environment jsdom
// Landscape on the phone: iOS reports the same safe area on both long sides, but only one holds
// the camera; the other side is filled. A regular iPhone on its side keeps the phone layout
// (drawer navigation, list beside the open email), and the Duo is told by its model.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { cameraSide, watchCameraSide, watchPhoneViewport } from '../phoneViewport';
import { useNarrow, useFoldSplit } from '../../ui/workspace/useNarrow';

const css = readFileSync(resolve('src/preview/phone.css'), 'utf8');
const root = document.documentElement;

afterEach(() => {
  root.removeAttribute('data-shell');
  root.removeAttribute('data-camera');
  root.removeAttribute('data-compact-workspace');
  delete root.dataset.fold;
  vi.unstubAllGlobals();
});

it('names the side the camera is on from the rotation', () => {
  expect(cameraSide(0)).toBe('');
  expect(cameraSide(180)).toBe('');
  expect(cameraSide(90)).toBe('left');
  expect(cameraSide(-90)).toBe('right');
  expect(cameraSide(270)).toBe('right');
});

it('marks the camera side on the root and follows a rotation', () => {
  const win = Object.assign(new EventTarget(), { screen: { orientation: { angle: 90 } } });
  const stop = watchCameraSide(win, root);
  expect(root.dataset.camera).toBe('left');
  win.screen.orientation.angle = 270;
  win.dispatchEvent(new Event('orientationchange'));
  expect(root.dataset.camera).toBe('right');
  stop();
});

it('pads only the camera side in landscape, and keeps the Duo rail where the clock is', () => {
  expect(css).toMatch(/\[data-camera=left\][^{]*\{[^}]*--phone-right:\s*0px/);
  expect(css).toMatch(/\[data-camera=right\][^{]*\{[^}]*--phone-left:\s*0px/);
  expect(css).toMatch(/--phone-insets:[^;]*var\(--phone-left\)/);
  expect(css).toMatch(/\[data-rail\]\s*\{[^}]*--phone-right:\s*max\(var\(--mv-rail\)/);
  expect(css).not.toMatch(/\[data-fold\]\s*\{[^}]*--phone-right/);
});

it('puts compose close and minimize in the Duo rail, and minimized bubbles clear of it', () => {
  // Marked on the element (fold.css slots), not placed by a rule that names it.
  const fold = readFileSync(resolve('src/styles/fold.css'), 'utf8');
  expect(fold).toMatch(/\[data-rail\] \[data-fold-slot\^=rail\] \{[^}]*position:\s*fixed/);
  expect(fold).toMatch(/\[data-fold-slot\^=rail-top\] \{[^}]*top: calc\(var\(--safe-top, env\(safe-area-inset-top\)\) \+ var\(--mv-rail-top\)\)/);
  expect(css).not.toMatch(/\[data-rail\][^{]*(compose-close|compose-minimize|close-viewer|compact-compose)/);
  expect(readFileSync(resolve('src/preview/phone.js'), 'utf8')).toMatch(/styles\/fold\.css/);
  expect(css).toMatch(/\[data-minimized-stack\][^{]*\{[^}]*right:\s*calc\(var\(--phone-right\)/);
  const modal = readFileSync(resolve('src/components/ComposeModal.jsx'), 'utf8');
  expect(modal).toMatch(/data-testid="compose-minimize" data-fold-slot="rail-top-2"/);
  expect(modal).toMatch(/data-testid="compose-close" data-fold-slot="rail-top"/);
  expect(readFileSync(resolve('src/components/email/CloseViewerButton.jsx'), 'utf8')).toMatch(/data-fold-slot="rail-bottom-2"/);
  const nav = readFileSync(resolve('src/ui/workspace/ResponsiveNavigation.jsx'), 'utf8');
  expect(nav).toMatch(/className="compact-compose"\s+data-fold-slot="rail-bottom"/);
  expect(nav).toMatch(/className="compact-actions" data-fold-slot="corner"/);
  expect(readFileSync(resolve('src/App.jsx'), 'utf8')).toMatch(/data-minimized-stack/);
});

it('keeps phone navigation on a regular iPhone on its side, with the list beside the email', () => {
  root.dataset.shell = 'mobile';
  vi.stubGlobal('matchMedia', (q) => ({ matches: q.includes('orientation: landscape') && q.includes('max-height: 500px'), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('innerWidth', 932);
  const hook = renderHook(() => [useNarrow(), useFoldSplit()]);
  act(() => window.dispatchEvent(new Event('resize')));
  expect(hook.result.current).toEqual([true, true]);
  hook.unmount();
});

it('keeps the line being typed in view while the keyboard is up', () => {
  const host = document.createElement('div');
  host.innerHTML = '<div class="compose-scroll"><div contenteditable="true">x</div></div>';
  document.body.append(host);
  const scroller = host.querySelector('.compose-scroll');
  const field = host.querySelector('[contenteditable]');
  Object.defineProperty(host, 'clientHeight', { value: 669 });
  scroller.getBoundingClientRect = () => ({ top: 60, bottom: 280, height: 220 });
  field.getBoundingClientRect = () => ({ top: 300, bottom: 340, height: 40 });
  vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
  const viewport = Object.assign(new EventTarget(), { height: 330, offsetTop: 0, scale: 1 });
  const stop = watchPhoneViewport(viewport, host);
  field.focus();
  scroller.scrollTop = 0;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  expect(scroller.scrollTop).toBeGreaterThan(0);
  stop();
  host.remove();
});

it('turns compact when the Duo is named after the first render, with no resize', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const hook = renderHook(() => [useNarrow(), useFoldSplit()]);
  expect(hook.result.current).toEqual([false, false]);
  // The model answers late (a launch from a notification): watchDuo sets the attribute only.
  await act(async () => { root.dataset.fold = 'open'; await Promise.resolve(); });
  expect(hook.result.current).toEqual([true, true]);
  expect(root.hasAttribute('data-compact-workspace')).toBe(true);
  hook.unmount();
});

it('re-reads the visible area when the app comes back from the background', () => {
  const host = document.createElement('div');
  document.body.append(host);
  Object.defineProperty(host, 'clientHeight', { value: 669 });
  const viewport = Object.assign(new EventTarget(), { height: 330, offsetTop: 300, scale: 1 });
  const stop = watchPhoneViewport(viewport, host);
  expect(host.style.getPropertyValue('--phone-top')).toBe('300px');
  // Away, the keyboard went and the pan ended, but no viewport event reached the page.
  Object.assign(viewport, { height: 669, offsetTop: 0 });
  document.dispatchEvent(new Event('visibilitychange'));
  expect(host.style.getPropertyValue('--phone-top')).toBe('0px');
  expect(host.style.getPropertyValue('--phone-height')).toBe('669px');
  expect(host.hasAttribute('data-phone-keyboard')).toBe(false);
  stop();
  host.remove();
});
