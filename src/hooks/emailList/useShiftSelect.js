import { useRef } from 'react';

const NESTED_CONTROL = 'button,a,input,label,[role="button"]';

/**
 * Shift-click on a list row selects every row between the last one ticked (or,
 * with none ticked, the open message) and this one, and opens nothing. It goes
 * by all of `rows`: React Aria's own range knows the drawn rows only, and does
 * nothing at all outside selection mode.
 *
 * @param {Function} rowKey - index => stable key of the row
 * @param {Function} membersOf - (index, isEnd) => the messages the row stands for
 * @returns {{ mark, range, handlers }} `mark(index)` after a plain tick; `handlers` go on the list element
 */
export function useShiftSelect({ rows, rowKey, membersOf, selKey, selected, current, select }) {
  const anchor = useRef(null);
  const mark = (index) => { anchor.current = rowKey(index); };
  const range = (target) => {
    let from = selected.size && anchor.current != null ? rows.findIndex((_, i) => rowKey(i) === anchor.current) : -1;
    if (from < 0 && current != null) from = rows.findIndex((_, i) => membersOf(i).some((m) => selKey(m) === current));
    if (from < 0) from = target;
    const picked = new Map();
    for (let i = Math.min(from, target); i <= Math.max(from, target); i++) {
      for (const m of membersOf(i, i === from || i === target)) picked.set(selKey(m), m);
    }
    mark(target);
    if (picked.size) select([...picked.values()], true);
  };
  // The row under a shifted press, or -1: the buttons inside a row keep their own click.
  const rowAt = (event) => {
    if (!event.shiftKey || event.button) return -1;
    const face = event.target.closest('.ios-face');
    const control = event.target.closest(NESTED_CONTROL);
    if (!face || (control && face.contains(control) && !control.matches('[data-testid^="sender-"]'))) return -1;
    return Number(face.closest('[data-index]')?.dataset.index ?? -1);
  };
  // React Aria must not see the press either: it ticks the row when the mouse goes down.
  const hold = (event) => { if (rowAt(event) >= 0) event.stopPropagation(); };
  const handlers = {
    onPointerDownCapture: hold,
    onMouseDownCapture: hold,
    onClickCapture: (event) => {
      const index = rowAt(event);
      if (index < 0) return;
      event.stopPropagation();
      range(index);
    },
  };
  return { mark, range, handlers };
}

/** `membersOf` for the list grouped by sender: an unfolded group between the ends is its rows, which follow it. */
export const senderItemMail = (items) => (index, isEnd) => {
  const item = items[index];
  if (item.type === 'sender-email') return [item.email];
  if (item.type === 'topic') return isEnd || items[index + 1]?.type !== 'sender-email' ? item.topic.emails : [];
  if (item.type === 'sender') return isEnd || items[index + 1]?.type !== 'topic' ? item.sender.topics.flatMap((topic) => topic.emails) : [];
  return [];
};

/** The same for the list grouped by sender, whose rows also have a checkbox (`changeAt`). */
export function useSenderShiftSelect({ items, virtualizer, eligible, select, selKey, ...rest }) {
  const mailOf = senderItemMail(items);
  const { mark, range, handlers } = useShiftSelect({ ...rest, rows: items, selKey, select,
    rowKey: (i) => virtualizer.options.getItemKey(i),
    membersOf: (i, isEnd) => mailOf(i, isEnd).filter((m) => eligible.has(selKey(m))) });
  const changeAt = (index) => (messages, checked, shiftKey) => {
    if (shiftKey) return range(index);
    mark(index);
    select(messages, checked);
  };
  return { handlers, changeAt };
}
