// @vitest-environment jsdom
// Compose takes a file dropped anywhere on it. React Aria's Dialog passes no drag handler on to the
// page, so the drop strip never showed and a file dropped on the header or the footer was ignored.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { animatedDialog as AnimatedDialog, dialog as Dialog, panel as Panel } from '../elements';

afterEach(cleanup);

it.each([['dialog', Dialog], ['animatedDialog', AnimatedDialog], ['panel', Panel]])('%s hears a file dragged over it and dropped', (_name, Surface) => {
  const heard = {};
  for (const name of ['onDragEnter', 'onDragOver', 'onDragLeave', 'onDrop', 'onDropCapture']) heard[name] = vi.fn();
  render(<Surface aria-label="Compose" data-testid="surface" {...heard}><h2>New Message</h2></Surface>);
  const surface = screen.getByTestId('surface');
  expect(surface.getAttribute('role')).toBe('dialog');
  const header = screen.getByText('New Message');
  fireEvent.dragEnter(header);
  fireEvent.dragOver(header);
  fireEvent.dragLeave(header);
  fireEvent.drop(header);
  for (const [name, handler] of Object.entries(heard)) expect(handler, name).toHaveBeenCalledTimes(1);
});
