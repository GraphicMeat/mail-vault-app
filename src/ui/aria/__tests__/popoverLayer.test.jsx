// @vitest-environment jsdom
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OverlayTriggerStateContext } from 'react-aria-components';
import { hasOpenPopover } from '../../../hooks/useDialogA11y';
import { Popover } from '../Popover';

vi.mock('react-aria-components', async (original) => ({
  ...(await original()),
  // One whose closing animation never ends.
  Popover: ({ children }) => <div>{children}</div>,
}));
afterEach(cleanup);

it('gives Escape up as soon as it closes, mounted or not', () => {
  const at = (isOpen) => (
    <OverlayTriggerStateContext.Provider value={{ isOpen, close() {} }}><Popover>List</Popover></OverlayTriggerStateContext.Provider>
  );
  const { rerender } = render(at(true));
  expect(hasOpenPopover()).toBe(true);
  rerender(at(false));
  expect(hasOpenPopover()).toBe(false);
});
