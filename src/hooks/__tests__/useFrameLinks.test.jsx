// @vitest-environment jsdom
import React, { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useFrameLinks } from '../useEmailLinks';

// A mail can be read, and its links clicked, long before its last image arrives and the frame loads.
function Reader({ srcDoc, onClick }) {
  const ref = useRef(null);
  useFrameLinks(ref, srcDoc, onClick);
  return <iframe ref={ref} title="mail" />;
}
let doc;
beforeEach(() => {
  vi.useFakeTimers();
  doc = document.implementation.createHTMLDocument('');
  vi.spyOn(HTMLIFrameElement.prototype, 'contentDocument', 'get').mockImplementation(() => doc);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
const click = () => doc.body.click();

it('hears a click before the frame has loaded, once', () => {
  const onClick = vi.fn();
  render(<Reader srcDoc="a" onClick={onClick} />);
  doc = document.implementation.createHTMLDocument('');
  act(() => { vi.advanceTimersByTime(500); });
  click();
  expect(onClick).toHaveBeenCalledTimes(1);
});

it('hears the middle button too, which would open a window of its own', () => {
  const onClick = vi.fn();
  render(<Reader srcDoc="a" onClick={onClick} />);
  act(() => { vi.advanceTimersByTime(500); });
  doc.body.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
  expect(onClick).toHaveBeenCalledTimes(1);
});

it('stops looking once loaded, and starts again for the next mail', () => {
  const onClick = vi.fn();
  const { container, rerender } = render(<Reader srcDoc="a" onClick={onClick} />);
  container.querySelector('iframe').dispatchEvent(new Event('load'));
  click();
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  rerender(<Reader srcDoc="b" onClick={onClick} />);
  doc = document.implementation.createHTMLDocument('');
  act(() => { vi.advanceTimersByTime(500); });
  click();
  expect(onClick).toHaveBeenCalledTimes(2);
});
