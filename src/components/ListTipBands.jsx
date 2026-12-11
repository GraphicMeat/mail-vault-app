import React, { useMemo } from 'react';
import { LifecycleListRow, LifecycleListTail, useListTips } from '../../components/LifecycleListRows';
import { useLifecycleStore } from '../../stores/lifecycleStore';
import { placeTips, listRowTime } from '../../utils/tipPlacement';
import { MONTH_HEADER_H } from '../../components/email/DateScrubber';

// No daily tips placed in the list.
const NO_TIPS = Object.freeze({ byIndex: new Map(), tail: [] });
const monthOf = (ms) => { const d = new Date(ms); return d.getFullYear() * 12 + d.getMonth(); };

/**
 * The daily tips, drawn in the inbox list among the mail at the time each came (utils/
 * tipPlacement.js), in the slot of the first row not newer than it, above that row: the list's
 * rows keep their indices, so nothing that acts on rows (selection, ranges, swipes, the scrubber,
 * keyboard and bulk actions) can reach a tip, and no count includes one. Only in the plain time-
 * ordered list of an INBOX or All inboxes; grouped by sender, in the explorer, an open view or an
 * empty inbox they are pinned above the list instead (`pinTips`), and a search shows none.
 *
 * `tipBandPx(i)`: the height the tips add to row i's slot; `tipBandsAt(index, item)`: that slot's
 * tip rows; `tail`: the tips older than every loaded row, drawn after the list.
 */
export function useListTipBands({
  threadedDisplay, rowCount, unreadOnly, isExplorer, emailListGrouping, activeViewId, searchActive,
  showSkeleton, loading, viewLoading, hasMoreEmails, monthHeaders, rowHeight, isCompact, listDensity, threadMode,
}) {
  const allListTips = useListTips();
  const openLifecycleId = useLifecycleStore(s => s.openId);
  const listTips = useMemo(() => (unreadOnly ? allListTips.filter(row => !row.seen || row.id === openLifecycleId) : allListTips),
    [allListTips, unreadOnly, openLifecycleId]);
  const tipsTimeOrdered = !isExplorer && emailListGrouping !== 'sender' && !activeViewId && !searchActive;
  const tipsInList = tipsTimeOrdered && rowCount > 0 && !(showSkeleton && loading) && !viewLoading;
  const pinTips = !tipsTimeOrdered || (rowCount === 0 && !loading);
  const tipPlacement = useMemo(
    () => (tipsInList && listTips.length ? placeTips(threadedDisplay, listTips, { complete: !hasMoreEmails }) : NO_TIPS),
    [tipsInList, listTips, threadedDisplay, hasMoreEmails],
  );
  const rowProps = { height: rowHeight, compact: isCompact, dense: listDensity === 'compact', threadSlot: threadMode === 'expandable' && !searchActive };
  const tipBandPx = i => (tipPlacement.byIndex.get(i)?.length || 0) * rowHeight;
  // A slot's tips, split by the month header the row may carry: a tip of another month sits above
  // it, one of the row's own month under it. `offset`: where the row itself starts in the slot.
  const tipBandsAt = (index, item) => {
    const tips = tipPlacement.byIndex.get(index);
    const header = monthHeaders.has(index) ? MONTH_HEADER_H : 0;
    if (!tips) return null;
    const rowMonth = monthOf(listRowTime(item));
    const above = header ? tips.filter(row => monthOf(row.atMs) !== rowMonth) : tips;
    const below = header ? tips.filter(row => monthOf(row.atMs) === rowMonth) : [];
    const draw = rows => rows.map(row => <LifecycleListRow key={row.id} row={row} {...rowProps} />);
    return { above: draw(above), below: draw(below), offset: header + tips.length * rowHeight };
  };
  const tail = tipsInList && tipPlacement.tail.length > 0 && !isExplorer && emailListGrouping !== 'sender'
    ? <LifecycleListTail rows={tipPlacement.tail} {...rowProps} />
    : null;
  return { pinTips, tipPlacement, tipBandPx, tipBandsAt, tail };
}
