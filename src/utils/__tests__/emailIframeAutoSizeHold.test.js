// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { attachEmailIframeAutoSize } from '../emailIframeAutoSize';

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

// Collapsed to be measured, a frame took the page's height with it: the pane jumped, and writing its
// scroll place back stopped the scroll under a finger.
it('keeps the height of the box around the frame while it measures, and never writes the scroll', () => {
  const pane = document.body.appendChild(document.createElement('div'));
  const box = pane.appendChild(document.createElement('div'));
  const iframe = box.appendChild(document.createElement('iframe'));
  pane.scrollTop = 300;
  const writes = vi.spyOn(pane, 'scrollTop', 'set');
  vi.spyOn(box, 'offsetHeight', 'get').mockReturnValue(900);
  const held = [];
  vi.spyOn(iframe.contentDocument.documentElement, 'getBoundingClientRect').mockImplementation(() => {
    held.push([iframe.style.height, box.style.minHeight]);
    return { top: 0, height: 700 };
  });
  const detach = attachEmailIframeAutoSize(iframe);
  expect(held).toContainEqual(['1px', '900px']);
  expect(iframe.style.height).toBe('708px');
  expect(box.style.minHeight).toBe('');
  expect(writes).not.toHaveBeenCalled();
  detach();
});
