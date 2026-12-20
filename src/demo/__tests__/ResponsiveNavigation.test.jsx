// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { actionMenu as Actions, MenuItem } from '../../ui/aria/panels';
import { Popover } from '../../components/ui/Popover';
import { CopyFields, FilterSheet, OperatorSheet, ResponsiveNavigation } from '../../ui/workspace/ResponsiveNavigation';

let media;
beforeEach(() => {
  vi.stubGlobal('CSS', { escape: String, supports: () => false });
  media = Object.assign(new EventTarget(), { matches: true, addListener: vi.fn(), removeListener: vi.fn() });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Sidebar({ onOpenSettings }) {
  return <button onClick={() => onOpenSettings('accounts')}>Accounts</button>;
}

it('opens the same sidebar in a drawer and forwards the selected settings section', async () => {
  const settings = vi.fn();
  render(
    <ResponsiveNavigation>
      <Sidebar onOpenSettings={settings} />
    </ResponsiveNavigation>,
  );
  expect(screen.queryByText('Accounts')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Folders' }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
  fireEvent.click(screen.getByText('Accounts'));
  expect(settings).toHaveBeenCalledWith('accounts');
  expect(screen.queryByRole('dialog')).toBeNull();
  act(() => {
    media.matches = false;
    media.dispatchEvent(new Event('change'));
  });
  expect(screen.getByText('Accounts')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Folders' })).toBeNull();
});

it('keeps folder popovers inside the drawer focus scope and dismisses only the popover', async () => {
  function Folders() {
    const [open, setOpen] = React.useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Choose folder</button>
        <Popover open={open} onClose={() => setOpen(false)}>
          <button onClick={() => setOpen(false)}>Projects</button>
        </Popover>
      </>
    );
  }
  render(<ResponsiveNavigation><Folders /></ResponsiveNavigation>);
  fireEvent.click(screen.getByRole('button', { name: 'Folders' }));
  const drawer = await screen.findByRole('dialog');
  fireEvent.click(screen.getByText('Choose folder'));
  const option = screen.getByRole('button', { name: 'Projects' });
  expect(drawer.contains(option)).toBe(true);
  fireEvent.click(option);
  expect(drawer.querySelector('.fixed.inset-0')).toBeNull();
  expect(screen.getByRole('dialog')).toBe(drawer);
});

it('keeps existing copy recipients visible and expands empty fields on request', () => {
  const fields = (hasRecipients) => (
    <CopyFields hasRecipients={hasRecipients}>Copy recipients</CopyFields>
  );
  const { rerender } = render(fields(false));
  expect(screen.queryByText('Copy recipients')).toBeNull();
  rerender(fields(true));
  expect(screen.getByText('Copy recipients')).toBeTruthy();
  rerender(fields(false));
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByText('Copy recipients')).toBeTruthy();
});

it('keeps the first menu item and every grouped action when fragments restart at key zero', () => {
  const customize = vi.fn();
  render(
    <Actions aria-label="Sidebar">
      <MenuItem onClick={customize}>Customize Sidebar</MenuItem>
      <>
        <MenuItem>Fold all</MenuItem>
        <MenuItem>Unfold all</MenuItem>
      </>
      <>
        <MenuItem>Focus</MenuItem>
        <MenuItem>Privacy</MenuItem>
      </>
    </Actions>,
  );
  expect(screen.getAllByRole('menuitem')).toHaveLength(5);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Customize Sidebar' }));
  expect(customize).toHaveBeenCalledOnce();
});

it('applies filters once from the phone sheet and keeps the desktop dropdown', async () => {
  const close = vi.fn();
  const search = vi.fn();
  const view = render(
    <FilterSheet dropdown={<div>Desktop filters</div>} onClose={close} onSearch={search}>
      <div>Phone filters</div>
    </FilterSheet>,
  );
  expect((await screen.findByRole('dialog')).textContent).toContain('Phone filters');
  expect(screen.queryByText('Desktop filters')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Search$/i }));
  expect(close).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledTimes(1);
  view.unmount();
  media.matches = false;
  render(<FilterSheet dropdown={<div>Desktop filters</div>} />);
  expect(screen.getByText('Desktop filters')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('stages operator selections until OK is pressed', async () => {
  const apply = vi.fn();
  render(<OperatorSheet operators={[{id:'subject',example:'subject:invoice'}, {id:'unread',example:'is:unread'}]}
    onClose={vi.fn()} onApply={apply} />);
  fireEvent.click(await screen.findByText('subject:invoice'));
  fireEvent.click(screen.getByText('is:unread'));
  expect(apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', {name:'OK'}));
  expect(apply).toHaveBeenCalledWith('subject:invoice is:unread');
});
