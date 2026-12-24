// Keeping the row being read where it is on screen while its list changes around it
// (useAnchoredVirtualizer).

/** The first item that ends below `top`; the items follow each other down the list. */
function firstBelow(items, top) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].end > top) high = middle;
    else low = middle + 1;
  }
  return Math.min(low, items.length - 1);
}

/**
 * How far down the first row in sight at `top` moved between two layouts of a list, or the nearest
 * row that is still there (the one under it before the one above). 0 when none is.
 *
 * A layout is `{ items, rowId }`: the slots as the virtualizer placed them, and what row index i is.
 * A row is measured at its slot's end: a month header or a lesson above it shares its slot and can
 * move to another row's.
 */
export function anchorShift(was, now, top) {
  if (!was.items.length || !now.items.length) return 0;
  const first = firstBelow(was.items, top);
  const id = was.rowId(first);
  if (now.items[first]?.end === was.items[first].end && now.rowId(first) === id) return 0;
  const at = new Map(now.items.map((item, i) => [now.rowId(i), item]));
  for (let away = 0; away < was.items.length; away++) {
    for (const i of away ? [first + away, first - away] : [first]) {
      const item = was.items[i] && at.get(was.rowId(i));
      if (item) return item.end - was.items[i].end;
    }
  }
  return 0;
}
