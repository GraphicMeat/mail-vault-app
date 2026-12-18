// The scroll container and date scrubber share TanStack's measurements.
// Keep stable message keys so overlapping cells retain focus and swipe state.
export function rowWindow(rows, virtualizer) {
  if (!virtualizer) return rows.map((_, index) => ({ index }));
  return virtualizer.getVirtualItems().filter(item => item.index < rows.length);
}

export function rowPosition(item) {
  if (item.start == null) return undefined;
  return { position: 'absolute', top: item.start, width: '100%', height: item.size };
}
