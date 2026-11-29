import { useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';

/**
 * Settings in a window of its own ("Open in new window"). Detaching moves Settings: once the
 * new window opens, the main window's copy closes. `payload()` is the state the new window
 * starts from, read when it says it is ready. `auxRef` holds `{token, label}` while it is open.
 */
export function useDetachedSettings({ closeSettings, payload }) {
  const auxRef = useRef(null);
  const payloadRef = useRef(payload);
  payloadRef.current = payload;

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
      const label = await invoke('open_auxiliary_window', { kind: 'settings', token });
      auxRef.current = { token, label };
      closeSettings();
    } catch (cause) {
      stopReady?.();
      console.warn('[settings] could not detach:', cause);
    }
  }, [closeSettings, focusDetached]);

  /** The detached window closed. */
  const forget = useCallback(() => { auxRef.current = null; }, []);

  return { auxRef, detach, focusDetached, forget };
}
