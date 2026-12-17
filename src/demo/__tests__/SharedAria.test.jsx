// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { scrollFolders } from '../../ui/aria/FolderStrip';
import { SenderPicker } from '../../ui/aria/SenderPicker';
import { MailCell } from '../../ui/aria/MailCell';
import { accounts, freshInstall } from '../aria/workspaceProfile';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('maps wheel lines and pages, leaving touchpad and zoom gestures alone', () => {
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientWidth', { value: 230 });
  const preventDefault = vi.fn();
  const wheel = { deltaY: 2, deltaX: 0, deltaMode: 1, preventDefault };
  scrollFolders(el, wheel);
  expect(el.scrollLeft).toBe(32);
  scrollFolders(el, { ...wheel, deltaY: 1, deltaMode: 2 });
  expect(el.scrollLeft).toBe(262);
  scrollFolders(el, { ...wheel, deltaX: 5 });
  scrollFolders(el, { ...wheel, ctrlKey: true });
  expect(preventDefault).toHaveBeenCalledTimes(2);
});
it('seeds five unique colors, keeping the unread mark on the sender line', () => {
  expect(new Set(accounts.map((a) => freshInstall.accountColors[a.id])).size).toBe(5);
  render(<MailCell sender="Ann" unread unreadLabel="Unread" subject="News" lines={2} />);
  expect(screen.getByText('Ann').parentElement).toBe(screen.getByLabelText('Unread').parentElement);
});
it('switches senders on one click with the full account and alias key', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('CSS', { escape: (s) => s });
  const options = accounts.map((a) => ({ ...a, value: a.id + ' ' + a.email, address: a.email }));
  const change = vi.fn();
  render(
    <SenderPicker ariaLabel="From" options={options} value={options[0].value} onChange={change} />,
  );
  fireEvent.click(screen.getByRole('button', { name: /From/ }));
  fireEvent.click(await screen.findByRole('option', { name: /Rowan Marsh/ }));
  expect(change).toHaveBeenCalledWith(options[1].value);
});

it('opens the custom account color dialog and accepts a hex value', async () => {
  const { Field } = await import('../../ui/aria/fields');
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('CSS', { escape: (s) => s });
  const change = vi.fn();
  render(<Field type="color" aria-label="Custom" value="#be123c" onChange={change} />);
  fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
  const input = await screen.findByRole('textbox');
  fireEvent.change(input, { target: { value: '#008877' } });
  fireEvent.blur(input);
  expect(change.mock.calls.at(-1)?.[0].target.value).toBe('#008877');
});
