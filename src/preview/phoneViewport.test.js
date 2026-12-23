// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNarrow, useFoldSplit } from '../ui/workspace/useNarrow';
import { watchPhoneViewport } from './phoneViewport';

it('keeps the unfolded Duo compact and restores wide layout on a tablet', () => {
  const root = document.documentElement;
  root.dataset.fold = 'open';
  const hook = renderHook(useNarrow);
  expect(hook.result.current).toBe(true);
  expect(root.hasAttribute('data-compact-workspace')).toBe(true);
  act(() => {
    delete root.dataset.fold;
    window.dispatchEvent(new Event('resize'));
  });
  expect(hook.result.current).toBe(false);
  expect(root.hasAttribute('data-compact-workspace')).toBe(false);
  hook.unmount();
});

it('keeps drawer navigation while switching between list-only and split mail', () => {
  const root = document.documentElement;
  root.dataset.fold = 'closed';
  const hook = renderHook(() => [useNarrow(), useFoldSplit()]);
  expect(hook.result.current).toEqual([true, false]);
  for (const open of [true, false]) {
    act(() => {
      root.dataset.fold = open ? 'open' : 'closed';
      window.dispatchEvent(new Event('resize'));
    });
    expect(hook.result.current).toEqual([true, open]);
  }
  hook.unmount();
  delete root.dataset.fold;
  root.removeAttribute('data-compact-workspace');
});

it('tracks keyboard resize, viewport panning and dismissal', () => {
  const viewport = Object.assign(new EventTarget(), { height: 644, offsetTop: 0, scale: 1 });
  const root = document.createElement('div');
  Object.defineProperty(root, 'clientHeight', { value: 644 });
  const stop = watchPhoneViewport(viewport, root);
  viewport.height = 305;
  viewport.dispatchEvent(new Event('resize'));
  expect(root.hasAttribute('data-phone-keyboard')).toBe(true);
  expect(root.style.getPropertyValue('--phone-height')).toBe('305px');
  viewport.offsetTop = 67;
  viewport.dispatchEvent(new Event('scroll'));
  expect(root.style.getPropertyValue('--phone-top')).toBe('67px');
  viewport.height = 644;
  viewport.offsetTop = 0;
  viewport.dispatchEvent(new Event('resize'));
  expect(root.style.getPropertyValue('--phone-height')).toBe('644px');
  expect(root.style.getPropertyValue('--phone-top')).toBe('0px');
  expect(root.hasAttribute('data-phone-keyboard')).toBe(false);
  stop();
  expect(root.style.getPropertyValue('--phone-top')).toBe('');
});

it('ends editing on a Duo fold without clearing the draft or blurring on keyboard resize', () => {
  const root = document.createElement('div');
  root.dataset.fold = 'closed';
  root.innerHTML = '<div class="compose-window"><input value="Draft"></div>';
  document.body.append(root);
  let width = 466;
  Object.defineProperty(root, 'clientWidth', { get: () => width });
  const viewport = Object.assign(new EventTarget(), { height: 330, offsetTop: 0, scale: 1 });
  const stop = watchPhoneViewport(viewport, root);
  const input = root.querySelector('input');
  input.focus();
  window.dispatchEvent(new Event('resize'));
  expect(document.activeElement).toBe(input);
  width = 951;
  window.dispatchEvent(new Event('resize'));
  expect(document.activeElement).not.toBe(input);
  expect(input.value).toBe('Draft');
  stop();
  root.remove();
});

// iOS draws a bar (arrows, check) over the page while a hardware keyboard types, and tells the page
// nothing: the visual viewport stays full. Send and Discard were under it.
it('keeps the page above the bar iOS shows with a hardware keyboard', () => {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: 874, offsetTop: 0, scale: 1 });
  const root = document.createElement('div');
  root.innerHTML = '<input id="to"><input id="tick" type="checkbox"><button>x</button>';
  document.body.append(root);
  Object.defineProperty(root, 'clientHeight', { value: 874 });
  const stop = watchPhoneViewport(viewport, root);
  const height = () => root.style.getPropertyValue('--phone-height');
  root.querySelector('#to').focus();
  expect(height()).toBe('874px');
  vi.advanceTimersByTime(700);
  expect(height()).toBe('812px');
  expect(root.hasAttribute('data-phone-keyboard')).toBe(true);
  expect(root.hasAttribute('data-key-bar')).toBe(true);
  // The screen keyboard says its own height, bar included.
  viewport.height = 540;
  viewport.dispatchEvent(new Event('resize'));
  expect(height()).toBe('540px');
  expect(root.hasAttribute('data-key-bar')).toBe(false);
  viewport.height = 874;
  viewport.dispatchEvent(new Event('resize'));
  expect(height()).toBe('812px');
  root.querySelector('#to').blur();
  vi.advanceTimersByTime(700);
  expect(height()).toBe('874px');
  expect(root.hasAttribute('data-phone-keyboard')).toBe(false);
  root.querySelector('#tick').focus();
  vi.advanceTimersByTime(700);
  expect(height()).toBe('874px');
  stop();
  const android = watchPhoneViewport(viewport, root, { keyBar: 0 });
  root.querySelector('#to').focus();
  vi.advanceTimersByTime(700);
  expect(height()).toBe('874px');
  android();
  root.remove();
  vi.useRealTimers();
});
