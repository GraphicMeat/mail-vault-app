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

// Every app window runs this once (main.jsx).
export function watchZoomShortcut(target = window) {
  if (!window.__TAURI__ || IS_MAC) return () => {};
  const onKey = (e) => {
    const step = STEPS[e.key];
    if (!step || !e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    Promise.resolve(invoke('zoom_window', { step })).catch(error => console.warn('[zoom] failed:', error));
  };
  target.addEventListener('keydown', onKey, true);
  return () => target.removeEventListener('keydown', onKey, true);
}
