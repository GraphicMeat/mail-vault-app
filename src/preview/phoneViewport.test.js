// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNarrow, useDuoSplit } from '../ui/workspace/useNarrow';
import { watchPhoneViewport } from './phoneViewport';

it('keeps the unfolded Duo compact and restores wide layout on a tablet', () => {
  const root = document.documentElement;
  root.classList.add('mv-duo', 'mv-duo-open');
  const hook = renderHook(useNarrow);
  expect(hook.result.current).toBe(true);
  expect(root.hasAttribute('data-compact-workspace')).toBe(true);
  act(() => {
    root.classList.remove('mv-duo', 'mv-duo-open');
    window.dispatchEvent(new Event('resize'));
  });
  expect(hook.result.current).toBe(false);
  expect(root.hasAttribute('data-compact-workspace')).toBe(false);
  hook.unmount();
});

it('keeps drawer navigation while switching between list-only and split mail', () => {
  const root = document.documentElement;
  root.classList.add('mv-duo');
  const hook = renderHook(() => [useNarrow(), useDuoSplit()]);
  expect(hook.result.current).toEqual([true, false]);
  for (const open of [true, false]) {
    act(() => {
      root.classList.toggle('mv-duo-open', open);
      window.dispatchEvent(new Event('resize'));
    });
    expect(hook.result.current).toEqual([true, open]);
  }
  hook.unmount();
  root.classList.remove('mv-duo');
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
  root.className = 'mv-duo';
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
