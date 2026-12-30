// @vitest-environment jsdom
// Landscape on the phone: it runs full screen, the safe areas iOS reports on both long sides
// ignored. A regular iPhone on its side keeps the phone layout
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

it('runs a phone on its side full screen, its top bar clear of the corners, and keeps the Duo rail', () => {
  expect(css).toMatch(/\[data-camera\]\s*\{[^}]*--phone-left:\s*0px;\s*--phone-right:\s*0px/);
  expect(css).toMatch(/\[data-camera\]\s*\{[^}]*\[data-fold-slot=corner\]\s*\{\s*padding-inline:\s*24px/);
  expect(css).toMatch(/--phone-insets:[^;]*var\(--phone-left\)/);
  // Settings and toasts follow the same sides, not the raw safe area.
  expect(css).toMatch(/\.settings-window \{\s*padding:[^;]*var\(--form-right\) 0 var\(--form-left\)/);
  expect(css).toMatch(/\.fixed:has\(> \.compose-window\) \{[^}]*padding:[^;]*var\(--form-right\) var\(--phone-bottom\) var\(--form-left\) !important/);
  // Labels start clear of the camera, on its side only.
  for (const side of ['left', 'right']) {
    expect(css).toContain(`html[data-shell=mobile][data-camera=${side}] { --camera-${side}: var(--safe-${side}, env(safe-area-inset-${side})); }`);
    expect(css).toMatch(new RegExp(`--form-${side}: max\\(var\\(--phone-${side}\\),[^;]*var\\(--camera-${side}, 0px\\)\\)`));
  }
  // So do the folder drawer's icons: the island covered them whole.
  expect(css).toMatch(/\.compact-drawer \.mail-sidebar \{\s*padding-left: var\(--camera-left, 0px\);\s*\}/);
  // And the list beside an open email: the island lay over the senders of the first rows. A foldable
  // has a small hole and its own rule (fold.css --hole-start).
  expect(css).toMatch(/\[data-camera\]:not\(\[data-fold\]\) \{\s*& \.mail-list \{ padding-left: var\(--camera-left, 0px\);[^}]*\}\s*& \[data-mail-reader\] \{ padding-right: var\(--camera-right, 0px\); \}\s*& :is\(\[data-testid=chat-view\], \[data-testid=contacts-view\], \[data-testid=notes-board\], \.insights-page\) \{ padding-inline: var\(--camera-left, 0px\) var\(--camera-right, 0px\); \}/);
  expect(css).not.toMatch(/left: calc\(var\(--safe-left/);
  // The Duo open reports a rotation too (the real device, 12-19): a page with a top bar keeps clear
  // of the clock there as it does upright (its Refresh sat behind it); the mail has the strip.
  expect(css).toMatch(/\[data-rail\]:not\(\[data-camera\]\)\s*\{[^}]*--phone-right:\s*max\(var\(--mv-rail\)/);
  expect(css).toMatch(/\[data-rail\] #root:has\(\[data-fold-slot=corner\], \.onboarding-page, \.subscribe-page\) \{\s*padding-right: max\(var\(--phone-right\), var\(--mv-rail\)\)/);
  expect(css).not.toMatch(/\[data-fold\]\s*\{[^}]*--phone-right/);
});

it('draws the list and the open email down to the bottom edge, their scroll clearing the home bar', () => {
  // Padding a pane leaves an empty strip over the home bar; the scroll content clears it instead.
  expect(css).toMatch(/& :is\(\.mail-list, \[data-mail-reader\]\) \.overflow-y-auto, & \.explorer-scroll \{\s*padding-bottom: var\(--phone-bottom\);\s*scroll-padding-bottom: var\(--phone-bottom\)/);
  // A notice that stays covers the last attachment unless the mail can scroll clear of it.
  expect(css).toMatch(/& \[data-mail-reader\] \.overflow-y-auto \{\s*padding-bottom: calc\(var\(--phone-bottom\) \+ var\(--toast-dock-height, 0px\)\);/);
  expect(css).not.toMatch(/\[data-mail-reader\] \{ padding-bottom/);
  expect(css).not.toMatch(/\.mail-list > \.overflow-y-auto/);
  // Settings keeps clear of the status cluster where there is one, on its side too: its Back and Close sit there.
  expect(css).toMatch(/--form-right: max\(var\(--phone-right\), var\(--fold-clear, 0px\), var\(--camera-right, 0px\)\)/);
  // Only where the page scrolls: an account page scrolls inside it (overflow-hidden), and its
  // own scrollers clear the home bar (the device, 12-19: a strip under Accounts).
  expect(css).toMatch(/\.settings-window \{[^}]*& \.settings-navigation \{ padding-bottom: var\(--phone-bottom\)[\s\S]*?& \.settings-content\.overflow-y-auto \{\s*padding-bottom: calc\(var\(--phone-bottom\) \+/);
  const settings = readFileSync(resolve('src/ui/workspace/mobile-settings.css'), 'utf8');
  for (const scroller of [
    // After the form rule (24px), which would otherwise win: Groups' last row sat under the home bar.
    /\.settings-form:not\(\.settings-form \.settings-form\)[\s\S]*& \.settings-content \.account-settings-page > \.settings-tabbed-page > \.settings-section-body \{ padding-bottom: calc\(24px \+ var\(--phone-bottom, 0px\) \+ var\(--toast-dock-height, 0px\)\); \}/,
    // Cleanup's list, not its box: the box's p-6 left a strip under the list.
    /\[class~='p-6'\]:has\(> \[data-testid='cleanup-summary'\]\) \{\s*padding-bottom: 0;\s*& > \.overflow-y-auto \{ padding-bottom: calc\(24px \+ var\(--phone-bottom, 0px\) \+ var\(--toast-dock-height, 0px\)\); \}/,
    /\.account-settings-page\[data-view='accounts'\] \.account-settings-layout \{[^}]*overflow-y: auto;[^}]*padding-bottom: calc\(var\(--phone-bottom, 0px\) \+ var\(--toast-dock-height, 0px\)\)/,
    /\.account-settings-page\[data-view='directory'\] \{\s*overflow-y: auto;\s*padding-bottom: calc\(var\(--phone-bottom, 0px\) \+ var\(--toast-dock-height, 0px\)\)/,
  ]) expect(settings).toMatch(scroller);
});

it('scrolls an open email as one, its header with it', () => {
  // A pinned header (subject, sender, actions: about 290pt) left the body a sliver on a phone.
  expect(css).toMatch(/\[data-compact-workspace\] :is\(\.email-reader, \.thread-reader\) \{\s*overflow-y: auto;(?:\s*& > \* \{ flex-shrink: 0; \})?\s*& > :is\(\.overflow-y-auto, \.thread-reader-content\), & > \.thread-reader-content > \.overflow-y-auto \{ flex: none; min-height: auto; overflow: visible; \}/);
});

it('puts Settings back and close low in the Duo rail', () => {
  const page = readFileSync(resolve('src/components/SettingsPage.jsx'), 'utf8');
  expect(page).toMatch(/aria-label=\{t\('common\.back'\)\}\s+data-fold-slot="rail-bottom-2"/);
  expect(page).toMatch(/aria-label=\{t\('common\.close'\)\} title=\{t\('common\.close'\)\} data-fold-slot="rail-bottom"/);
  // The header's own button styling leaves a button the rail holds to the slot.
  expect(readFileSync(resolve('src/ui/workspace/mobile-settings.css'), 'utf8'))
    .toMatch(/> button\[aria-label\]:not\(:root\[data-rail\] \[data-fold-slot\^=rail\]\) \{/);
  // A low rail button is a muted circle unless it brings its own surface (Compose's accent).
  const fold = readFileSync(resolve('src/styles/fold.css'), 'utf8');
  expect(fold).toMatch(/:where\(:root\[data-rail\]\) \[data-fold-slot\^=rail-bottom\] \{ background: var\(--mail-surface-hover\); \}/);
});

it('puts compose close and minimize in the Duo rail, and minimized bubbles clear of it', () => {
  // Marked on the element (fold.css slots), not placed by a rule that names it.
  const fold = readFileSync(resolve('src/styles/fold.css'), 'utf8');
  expect(fold).toMatch(/\[data-rail\] \[data-fold-slot\^=rail\] \{[^}]*position:\s*fixed/);
  expect(fold).toMatch(/\[data-fold-slot\^=rail-top\] \{[^}]*top: calc\(var\(--safe-top, env\(safe-area-inset-top\)\) \+ var\(--mv-rail-top\) \+ var\(--phone-top, 0px\)\)/);
  expect(css).not.toMatch(/\[data-rail\][^{]*(compose-close|compose-minimize|close-viewer|compact-compose)/);
  expect(readFileSync(resolve('src/preview/phone.js'), 'utf8')).toMatch(/styles\/fold\.css/);
  // At the bottom, over whatever toasts are up: at the top right they lay over the list's and the
  // email's own buttons (search, select, filters).
  expect(css).toMatch(/\[data-minimized-stack\] \{\s*top: auto;\s*right: calc\(var\(--phone-right\) \+ 12px\);\s*bottom: calc\(var\(--phone-bottom\) \+ 12px \+ var\(--toast-dock-height, 0px\)\);/);
  const modal = readFileSync(resolve('src/components/ComposeModal.jsx'), 'utf8');
  expect(modal).toMatch(/data-testid="compose-minimize" data-fold-slot="rail-top-2"/);
  expect(modal).toMatch(/data-testid="compose-close" data-fold-slot="rail-top"/);
  expect(readFileSync(resolve('src/components/email/CloseViewerButton.jsx'), 'utf8')).toMatch(/data-fold-slot="rail-bottom-2"/);
  const nav = readFileSync(resolve('src/ui/workspace/ResponsiveNavigation.jsx'), 'utf8');
  expect(nav).toMatch(/className="compact-compose"\s+data-fold-slot="rail-bottom"/);
  expect(nav).toMatch(/className="compact-actions" data-fold-slot="corner"/);
  expect(readFileSync(resolve('src/App.jsx'), 'utf8')).toMatch(/data-minimized-stack/);
});

// A finger never hovers: Discard on a minimized draft was there to hit, and not to see.
it('shows on a touch screen the buttons that only a mouse over them brings out', () => {
  const chrome = readFileSync(resolve('src/styles/app-chrome.css'), 'utf8');
  expect(chrome).toMatch(/@media \(hover: none\) \{\s*\.opacity-0\.group-hover\\:opacity-100 \{ opacity: 1; \}/);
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

it('keeps a full height dialog clear of the clock and the home bar', () => {
  // The chat's full message ran from 16px: its title and Close sat under the camera.
  expect(css).toMatch(/\.fixed\.p-4:has\(> \.mail-dialog:not\([^{]*\)\) \{\s*padding-top: max\(1rem, var\(--safe-top, env\(safe-area-inset-top\)\)\);\s*padding-bottom: max\(1rem, var\(--phone-bottom\)\)/);
});
