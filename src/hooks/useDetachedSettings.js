import { useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';

/**
 * Settings in a window of its own. In the desktop app that is the only place it opens
 * (`open`); the main window's copy remains for the website demo, which has no windows, and
 * for WebDriver specs (settingsOpensInWindow). Detaching moves Settings: once the new window
 * opens, the main window's copy closes. `payload()` is the state the new window starts from,
 * read when it says it is ready; `windowSize()` the size it was last left at.
 * `auxRef` holds `{token, label}` while it is open.
 */
export function useDetachedSettings({ closeSettings, payload, windowSize }) {
  const auxRef = useRef(null);
  const openingRef = useRef(null);
  const payloadRef = useRef(payload);
  payloadRef.current = payload;
  const windowSizeRef = useRef(windowSize);
  windowSizeRef.current = windowSize;

  const openWindow = useCallback(async () => {
    const label = auxRef.current?.label;
    return label ? WebviewWindow.getByLabel(label) : null;
  }, []);

  /** Brings the detached Settings forward; false when there is none. */
  const focusDetached = useCallback(async () => {
    const existing = await openWindow().catch(() => null);
    if (!existing) return false;
    await existing.setFocus();
    return true;
  }, [openWindow]);

  const detach = useCallback(async request => {
    // Already in its own window (a page asked for opened a copy here): move there.
    if (await focusDetached()) { closeSettings(); return; }
    const token = crypto.randomUUID();
    let stopReady;
    try {
      stopReady = await listen('settings-window-ready', async event => {
        if (event.payload?.token !== token) return;
        await emitTo(event.payload.label, 'settings-window-payload', { token, request, ...payloadRef.current() });
        stopReady?.();
      });
      const size = windowSizeRef.current?.();
      const label = await invoke('open_auxiliary_window', { kind: 'settings', token,
        ...(size ? { width: size.width, height: size.height } : {}) });
      auxRef.current = { token, label };
      closeSettings();
    } catch (cause) {
      stopReady?.();
      console.warn('[settings] could not open its window:', cause);
    }
  }, [closeSettings, focusDetached]);

  /**
   * Settings, in its window: the open one comes forward, taken to the page asked for
   * (`request.tab`); otherwise a new one opens there. A second ask while the first window
   * is still opening waits for it rather than opening another.
   */
  const open = useCallback(async request => {
    const waited = openingRef.current;
    if (waited) await waited;
    const current = auxRef.current;
    const existing = current ? await openWindow().catch(() => null) : null;
    // A window that only just opened may not be listed yet: it is still the one.
    if (current && (existing || waited)) {
      if (request?.tab) {
        await emitTo(current.label, 'settings-window-navigate', { token: current.token, request }).catch(() => {});
      }
      await existing?.setFocus();
      return;
    }
    const opening = detach(request);
    openingRef.current = opening;
    try { await opening; } finally { if (openingRef.current === opening) openingRef.current = null; }
  }, [detach, openWindow]);

  /** The detached window closed. */
  const forget = useCallback(() => { auxRef.current = null; }, []);

  return { auxRef, detach, open, focusDetached, forget };
}

/**
 * Whether the app can open windows of its own (`open_auxiliary_window`): the desktop app only.
 * The website demo has no Tauri at all, and the phone shell (mobile.html, `data-shell="mobile"`)
 * is Tauri with a single webview and no such command.
 */
export function hasAppWindows(win = window) {
  if (!win?.__TAURI_INTERNALS__) return false;
  return win.document?.documentElement?.dataset?.shell !== 'mobile';
}

/**
 * Whether Settings opens in a window of its own: always in the desktop app. The website demo
 * and the phone have no windows. WebDriver specs drive Settings inside the main window unless
 * one sets `__SETTINGS_IN_WINDOW__` (connected-settings-window.test.js).
 */
export function settingsOpensInWindow(win = window) {
  if (!hasAppWindows(win)) return false;
  return !('__WEBDRIVER__' in win) || !!win.__SETTINGS_IN_WINDOW__;
}
