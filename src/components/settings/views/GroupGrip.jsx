// Ordering account groups by a grip on each group's name: Settings > Accounts (AccountsView.jsx)
// and Customize Sidebar (sidebar/SidebarCustomize.jsx). A pointer or a finger drags it (the grip
// takes no scroll), its arrow keys move it one place.
import React, { useEffect, useRef, useState } from 'react';
import { GripVertical } from 'lucide-react';

/**
 * Dragging a group by its grip: the pointer picks the named group it is dropped before (null:
 * last), measured from each `[data-group-name]` in the grip's `[data-group-list]`. Ungrouped
 * accounts never move, so they are no target. `onDrop(name, beforeName)` runs on release.
 */
export function useGroupDrag(onDrop) {
  const pointerRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const cancel = () => {
    pointerRef.current = null;
    setDrag(null);
  };
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key === 'Escape' && pointerRef.current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', cancel);
    };
  }, []);
  const start = (event, name) => {
    if (event.button !== 0 || event.isPrimary === false || pointerRef.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointerRef.current = {
      name, pointerId: event.pointerId, list: event.currentTarget.closest('[data-group-list]'),
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
    };
  };
  const move = event => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.active ||= Math.hypot(pointer.x - pointer.startX, pointer.y - pointer.startY) >= 5;
    if (!pointer.active || !pointer.list) return;
    const box = pointer.list.getBoundingClientRect();
    pointer.overList = pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom;
    pointer.beforeName = [...pointer.list.querySelectorAll('[data-group-name]')].find(section => {
      const rect = section.getBoundingClientRect();
      return pointer.y < rect.top + rect.height / 2;
    })?.dataset.groupName ?? null;
    setDrag({ name: pointer.name, x: pointer.x, y: pointer.y, overList: pointer.overList, beforeName: pointer.beforeName });
  };
  const finish = event => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    move(event);
    if (pointer.active && pointer.overList) onDrop(pointer.name, pointer.beforeName);
    cancel();
  };
  return { drag, start, move, finish, cancel };
}

/** The grip on group `name`'s header. `onShift(-1 | 1)` moves it one place from the keyboard. */
export function GroupGrip({ groupDrag, name, label, title, onShift }) {
  return (
    <button type="button" className="account-settings-drag-handle account-settings-group-grip" aria-label={label} title={title}
      onPointerDown={event => groupDrag.start(event, name)} onPointerMove={groupDrag.move}
      onPointerUp={groupDrag.finish} onPointerCancel={groupDrag.cancel} onLostPointerCapture={groupDrag.cancel}
      onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        onShift(event.key === 'ArrowUp' ? -1 : 1);
      }}>
      <GripVertical size={14} aria-hidden="true" />
    </button>
  );
}

/** The drop marker attributes for group `name`, the `index`th of `count` sections. */
export const groupDropAttrs = (drag, name, index, count) => ({
  'data-group-drop-before': drag?.overList && name !== null && drag.beforeName === name || undefined,
  'data-group-drop-end': drag?.overList && drag.beforeName === null && index === count - 1 || undefined,
});
