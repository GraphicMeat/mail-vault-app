// @vitest-environment jsdom
// A conversation scrolls to its open message over a few frames. Closed in between, the next frame
// threw "Cannot read properties of null (reading 'requestAnimationFrame')". The real virtualizer here.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';

vi.mock('../../hooks/useChatBodyLoader', async () => {
  const { emailKey } = await import('../../stores/slices/unifiedHelpers');
  return { emailKey, useChatBodyLoader: () => ({ bodiesMapRef: { current: new Map() }, registerListener: () => () => {} }) };
});
vi.mock('../email/EmailActionBar', () => ({ EmailActionBar: () => null }));
const { ChatBubbleView } = await import('../ChatBubbleView');
const { ThreadView } = await import('../email/ThreadView');
const { useMeasuredVirtualizer } = await import('../../hooks/useMeasuredVirtualizer');

let frames;
const nextFrame = () => act(() => { frames.splice(0).forEach((run) => run(0)); });
beforeEach(() => {
  frames = [];
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((run) => frames.push(run));
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const emails = [1, 2, 3].map((uid) => ({ uid, _accountId: 'demo', _mailbox: 'INBOX', date: `2026-09-0${uid}`, flags: [],
  from: { name: 'Nell', address: 'nell@example.com' }, to: [], subject: 'Studio plans', text: 'Shall we meet at two?' }));

it('a chat closed while it scrolls to its last message', () => {
  const { container, unmount } = render(<ChatBubbleView correspondent={{ name: 'Nell', email: 'nell@example.com' }}
    threadId="studio" threadsMap={new Map([['studio', { subject: 'Studio plans', emails }]])}
    userEmail="rowan@example.com" onBack={() => {}} />);
  expect(container.querySelectorAll('[data-index]').length).toBeGreaterThan(3);
  nextFrame(); // the chat's own frame, which starts the scroll
  expect(frames.length).toBeGreaterThan(0);
  unmount();
  expect(nextFrame).not.toThrow();
});

it('a conversation closed while it scrolls to its open message', () => {
  const { container, unmount } = render(<ThreadView thread={{ threadId: 'one', subject: 'Studio plans', emails, messageCount: 3 }} />);
  expect(container.querySelectorAll('[data-index]')).toHaveLength(3);
  expect(frames.length).toBeGreaterThan(0);
  unmount();
  expect(nextFrame).not.toThrow();
});

it('a list whose box goes while the component stays', () => {
  const box = document.body.appendChild(document.createElement('div'));
  const row = box.appendChild(document.createElement('div'));
  row.dataset.index = '1';
  const { result, rerender } = renderHook(({ el }) => useMeasuredVirtualizer({
    count: 5, getScrollElement: () => el, estimateSize: () => 50, measureElement: () => 70,
  }), { initialProps: { el: box } });
  act(() => { result.current.measureElement(row); result.current.scrollToIndex(4); });
  rerender({ el: null });
  expect(frames).toHaveLength(1);
  expect(nextFrame).not.toThrow();
  box.remove();
});

it('a list still there looks again a frame later, once its rows are measured', () => {
  const box = document.body.appendChild(document.createElement('div'));
  const row = box.appendChild(document.createElement('div'));
  row.dataset.index = '1';
  const { result } = renderHook(() => useMeasuredVirtualizer({
    count: 5, getScrollElement: () => box, estimateSize: () => 50, measureElement: () => 70,
  }));
  act(() => { result.current.measureElement(row); result.current.scrollToIndex(4); });
  nextFrame();
  expect(frames).toHaveLength(1);
  box.remove();
});
