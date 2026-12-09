import React from 'react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';

const STEP = 24;

/**
 * The drag handle on top of the own-section folders: dragging up makes them taller, the accounts above
 * take the rest. Arrow keys step it. The height is a setting; CSS keeps room for the accounts.
 */
export function FolderSectionResizer() {
  const t = useT();
  const height = useSettingsStore(s => s.sidebarFolderHeight);
  const setHeight = useSettingsStore(s => s.setSidebarFolderHeight);
  const section = handle => handle?.nextElementSibling;

  const onPointerDown = event => {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    const start = section(handle)?.offsetHeight;
    if (!start) return;
    event.preventDefault();
    handle.setPointerCapture?.(event.pointerId);
    const startY = event.clientY;
    const move = e => setHeight(start - (e.clientY - startY));
    const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };
  const onKeyDown = event => {
    const delta = event.key === 'ArrowUp' ? STEP : event.key === 'ArrowDown' ? -STEP : 0;
    if (!delta) return;
    event.preventDefault();
    const current = height || section(event.currentTarget)?.offsetHeight || 0;
    setHeight(current + delta);
  };

  return <div role="separator" aria-orientation="horizontal" aria-label={t('sidebar.resizeFolders')} tabIndex={0}
    aria-valuenow={height || undefined} className="sidebar-folder-resizer" data-testid="folder-resizer"
    onPointerDown={onPointerDown} onKeyDown={onKeyDown} />;
}
