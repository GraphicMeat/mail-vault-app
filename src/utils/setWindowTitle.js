import { invoke } from '@tauri-apps/api/core';

// Titles a pop-out window. macOS puts the traffic lights back at its default
// place when the title changes, so the title bar is redrawn after it.
export async function setWindowTitle(window, title) {
  await window?.setTitle?.(title);
  await invoke('redraw_titlebar');
}
