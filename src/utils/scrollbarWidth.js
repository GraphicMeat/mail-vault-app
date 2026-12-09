/** Width a classic scrollbar takes from a scrolling box; 0 with overlay scrollbars. */
export function scrollbarWidth(doc = document) {
  const probe = doc.createElement('div');
  probe.style.cssText = 'position:absolute;top:-9999px;width:100px;height:50px;overflow-y:scroll';
  doc.body.appendChild(probe);
  const width = Math.max(0, probe.offsetWidth - probe.clientWidth);
  probe.remove();
  return width;
}
