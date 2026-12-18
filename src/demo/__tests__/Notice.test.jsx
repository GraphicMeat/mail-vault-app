// @vitest-environment jsdom
import React from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Notice } from '../../ui/aria/Notice';

it('keeps the message and action inside the painted toast card', () => {
  const dismiss = vi.fn();
  const {container, unmount} = render(
    <div className="bg-mail-danger-tint">
      <Notice>Sync failed<button onClick={dismiss}>Dismiss</button></Notice>
    </div>,
  );
  const card = container.firstElementChild;
  expect(card.contains(screen.getByText('Sync failed'))).toBe(true);
  const button = screen.getByRole('button', {name:'Dismiss'});
  expect(card.contains(button)).toBe(true);
  fireEvent.click(button);
  expect(dismiss).toHaveBeenCalledOnce();
  unmount();
  expect(screen.queryByText('Sync failed')).toBeNull();
});
