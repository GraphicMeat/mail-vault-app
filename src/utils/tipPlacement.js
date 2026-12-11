// Where the daily tips sit in the inbox list: among the mail, at the time each
// was delivered, as a mail of that date would. The list's own rows
// (`threadedDisplay`, newest first) never change: a tip is attached to the first
// top-level row not newer than it and drawn in that row's slot above it, the way
// a month's header is (EmailList). So selection, ranges, the date scrubber and
// the swipes keep their indices, and no list action can reach a tip.

const time = (value) => {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** A list row's time: a conversation's newest message, else the message's own date. */
export function listRowTime(item) {
  if (item?.type === 'thread') return time(item.thread?.lastDate ?? item.thread?.lastEmail?.date);
  return time(item?.email?.date);
}

/**
 * `items`: the list's rows, newest first; `tips`: the tip rows to place (lifecycle rows with
 * `atMs`). Answers `byIndex` (row index to the tips drawn above that row, newest first) and `tail`
 * (tips older than every row, drawn after the list). `complete`: every message of the folder is
 * loaded; while more can load, a tip older than every loaded row waits for its place instead.
 * Never between a conversation and its unfolded replies.
 */
export function placeTips(items, tips, { complete = true } = {}) {
  const byIndex = new Map();
  const tail = [];
  const sorted = [...(tips || [])].filter((tip) => Number.isFinite(tip?.atMs)).sort((a, b) => b.atMs - a.atMs);
  let index = 0;
  for (const tip of sorted) {
    while (index < (items?.length || 0)) {
      const item = items[index];
      const at = listRowTime(item);
      if (item?.type !== 'thread-member' && at != null && at <= tip.atMs) break;
      index++;
    }
    if (index < (items?.length || 0)) {
      if (!byIndex.has(index)) byIndex.set(index, []);
      byIndex.get(index).push(tip);
    } else if (complete) {
      tail.push(tip);
    }
  }
  return { byIndex, tail };
}
