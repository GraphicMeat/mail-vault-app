// ── zoomShortcut — Ctrl+= / Ctrl+- / Ctrl+0 on Windows and Linux ──
//
// Zoom is per window and the shell owns it (src-tauri/src/zoom.rs). On macOS
// View > Zoom In / Zoom Out / Actual Size carry Cmd+= / Cmd+- / Cmd+0 and
// reach every window, the reading pop-out too. Windows has no menu bar and
// Linux's has no View menu, so there the key reaches the page instead.

import { invoke } from '@tauri-apps/api/core';

const UA = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
const IS_MAC = /Macintosh|Mac OS X/.test(UA) && !/Mobile/.test(UA);

const STEPS = { '=': 'in', '+': 'in', '-': 'out', 0: 'reset' };

// The open attachment preview zooms its own content: while it holds the
// capture, the zoom keys (and on macOS the View menu items) go to it.
let capture = null;

// Every app window runs this once (main.jsx).
export function watchZoomShortcut(target = window) {
  if (!window.__TAURI__) return () => {};
  if (IS_MAC) {
    // A reload with the preview open never ran its release: the shell would
    // keep sending View > Zoom to a page that no longer listens.
    Promise.resolve(invoke('set_zoom_capture', { on: false })).catch(error => console.warn('[zoom] reset capture failed:', error));
    return () => {};
  }
  const onKey = (e) => {
    const step = STEPS[e.key];
    if (!step || !e.ctrlKey || e.altKey || e.metaKey) return;
    if (capture) return; // captureZoomKeys' own listener answers it
    e.preventDefault();
    Promise.resolve(invoke('zoom_window', { step })).catch(error => console.warn('[zoom] failed:', error));
  };
  target.addEventListener('keydown', onKey, true);
  return () => target.removeEventListener('keydown', onKey, true);
}

/**
 * Route the zoom keys to `handler(step)` ('in' | 'out' | 'reset') instead of
 * the window, until the returned release runs. On macOS the View menu's
 * accelerators eat Cmd+= / Cmd+- / Cmd+0 before the page sees them, so the
 * shell is asked to forward them (`set_zoom_capture`, event `zoom-capture`).
 */
export function captureZoomKeys(handler) {
  const own = (step) => handler(step);
  capture = own;
  const cleanups = [];
  if (window.__TAURI__ && IS_MAC) {
    Promise.resolve(invoke('set_zoom_capture', { on: true })).catch(error => console.warn('[zoom] capture failed:', error));
    let stopListen = null;
    let released = false;
    import('@tauri-apps/api/webviewWindow')
      .then(({ getCurrentWebviewWindow }) => getCurrentWebviewWindow().listen('zoom-capture', (event) => {
        if (capture === own && STEPS_BY_NAME.has(event.payload)) handler(event.payload);
      }))
      .then((un) => { if (released) un(); else stopListen = un; })
      .catch(error => console.warn('[zoom] capture listen failed:', error));
    cleanups.push(() => {
      released = true;
      if (stopListen) stopListen();
      Promise.resolve(invoke('set_zoom_capture', { on: false })).catch(error => console.warn('[zoom] release failed:', error));
    });
  } else {
    const onKey = (e) => {
      const step = STEPS[e.key];
      const modifier = window.__TAURI__ ? e.ctrlKey && !e.metaKey : (e.ctrlKey || e.metaKey);
      if (!step || !modifier || e.altKey || capture !== own) return;
      e.preventDefault();
      e.stopPropagation();
      handler(step);
    };
    window.addEventListener('keydown', onKey, true);
    cleanups.push(() => window.removeEventListener('keydown', onKey, true));
  }
  return () => {
    if (capture === own) capture = null;
    cleanups.forEach(fn => fn());
  };
}

const STEPS_BY_NAME = new Set(['in', 'out', 'reset']);
