// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MailGrid, MailSample } from '../../ui/workspace/MailGrid';

const rows = [1, 2, 3, 4].map((uid) => ({
  type: 'email',
  email: {
    uid,
    from: { name: 'Sender', address: 'sender@example.com' },
    subject: 'Message ' + uid,
    flags: [],
  },
}));

function Inbox({ editing, openEmail }) {
  const [selected, setSelected] = useState(new Set());
  return (
    <MailGrid
      label="Inbox"
      rows={rows}
      rowKey={(i) => 'mail-' + i}
      selKey={(e) => e.uid}
      selected={selected}
      editing={editing}
      monthHeaders={new Set()}
      openEmail={openEmail}
      select={(messages, checked) =>
        setSelected((previous) => {
          const next = new Set(previous);
          for (const m of messages) checked ? next.add(m.uid) : next.delete(m.uid);
          return next;
        })
      }
    />
  );
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (callback) => setTimeout(callback, 1));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('omits empty snippet elements until an indexed preview is available', () => {
  const { container } = render(<Inbox />);
  expect(screen.getAllByTestId('email-row')).toHaveLength(rows.length);
  expect(container.querySelector('[data-testid="row-snippet"]')).toBeNull();
});

it('opens the actual message from the grid without entering selection mode', () => {
  const open = vi.fn();
  render(<Inbox openEmail={open} />);
  expect(screen.getByRole('grid', { name: 'Inbox' })).toBeTruthy();
  fireEvent.click(screen.getAllByRole('row')[1]);
  expect(open).toHaveBeenCalledWith(2, rows[1].email);
});

it('retains the range anchor across controlled selection updates', () => {
  const open = vi.fn();
  render(<Inbox editing openEmail={open} />);
  fireEvent.click(screen.getAllByRole('row')[1]);
  fireEvent.click(screen.getAllByRole('row')[3], { shiftKey: true });
  expect(screen.getAllByRole('row', { selected: true })).toHaveLength(3);
  expect(open).not.toHaveBeenCalled();
});

it('applies message layout and preview changes to mounted iOS rows', () => {
  const props = {
    rows: rows.map(row => ({ ...row, email: { ...row.email, previewText: "Indexed body" } })),
    rowKey: (i) => 'mail-' + i,
    selKey: (e) => e.uid,
    selected: new Set(),
    monthHeaders: new Set(),
    label: 'Inbox',
  };
  const { rerender } = render(<MailGrid {...props} lines={2} rowHeight={84} compact />);
  const grid = screen.getByRole('grid', { name: 'Inbox' });
  expect(grid.style.getPropertyValue('--row-height')).toBe('84px');
  expect(screen.getAllByTestId('row-snippet')).toHaveLength(4);
  rerender(<MailGrid {...props} lines={0} rowHeight={40} dense compact={false} />);
  expect(grid.style.getPropertyValue('--row-height')).toBe('40px');
  expect(grid.hasAttribute('data-dense')).toBe(true);
  expect(grid.hasAttribute('data-compact')).toBe(false);
  expect(screen.queryByTestId('row-snippet')).toBeNull();
});

it('uses the inbox cell in settings without enabling swipe deletion', () => {
  const messages = [{ sender: 'Nell', subject: 'Design', snippet: 'Two line example' }];
  const { container, rerender } = render(
    <MailSample messages={messages} previewLines={2} density="comfortable" singleLine={false} />,
  );
  const sample = container.querySelector('.ios-sample');
  expect(sample.hasAttribute('inert')).toBe(true);
  expect(sample.querySelector('.ios-row .ios-face .ios-preview').textContent).toBe(
    'Two line example',
  );
  expect(sample.querySelector('.ios-delete')).toBeNull();
  expect(sample.style.getPropertyValue('--row-height')).toBe('84px');
  rerender(<MailSample messages={messages} previewLines={0} density="compact" singleLine />);
  expect(sample.hasAttribute('data-dense')).toBe(true);
  expect(sample.hasAttribute('data-compact')).toBe(false);
  expect(sample.querySelector('.ios-preview')).toBeNull();
});

it('updates tint, bar and sidebar hover for a row spanning accounts', async () => {
  const { useSettingsStore } = await import('../../stores/settingsStore');
  const { useAccountHoverStore } = await import('../../stores/accountHoverStore');
  const { act } = await import('@testing-library/react');
  const before = useSettingsStore.getState().accountRowMarks;
  const setMarks = (marks) => act(() => useSettingsStore.getState().setAccountRowMarks(marks));
  const email = { ...rows[0].email, _accountId: 'work', _accountEmail: 'work@example.test' };
  try {
    setMarks({ tint: true, bar: false, sidebar: true });
    const { container } = render(
      <MailGrid
        label="All Inboxes"
        rows={[{ email }]}
        rowKey={() => 'work:1'}
        selKey={(e) => e.uid}
        selected={new Set()}
        monthHeaders={new Set()}
        unifiedInbox
        accountColors={{ work: '#336699' }}
      />,
    );
    const face = container.querySelector('.ios-face');
    expect(face.querySelector('.row-account-tint')).toBeTruthy();
    expect(face.querySelector('.row-account-bar')).toBeNull();
    fireEvent.mouseEnter(face);
    expect(useAccountHoverStore.getState().accountId).toBe('work');
    fireEvent.mouseLeave(face);
    expect(useAccountHoverStore.getState().accountId).toBeNull();
    setMarks({ tint: false, bar: true });
    expect(face.querySelector('.row-account-tint')).toBeNull();
    expect(face.querySelector('.row-account-bar')).toBeTruthy();
  } finally {
    setMarks(before);
  }
});

it('uses the configured swipe actions and removes them in edit mode', async () => {
  const { useSettingsStore } = await import('../../stores/settingsStore');
  const { act } = await import('@testing-library/react');
  const { swipeLeftAction, swipeRightAction } = useSettingsStore.getState();
  const grid = (editing) => (
    <MailGrid
      label="Inbox"
      rows={rows}
      rowKey={String}
      selKey={(e) => e.uid}
      selected={new Set()}
      editing={editing}
      monthHeaders={new Set()}
      renderActions={() => null}
    />
  );
  const { container, rerender } = render(grid(false));
  try {
    act(() => useSettingsStore.setState({ swipeLeftAction: 'delete', swipeRightAction: 'star' }));
    expect(container.querySelectorAll('.swipe-star')).toHaveLength(rows.length);
    expect(container.querySelectorAll('.swipe-delete')).toHaveLength(rows.length);
    act(() => useSettingsStore.setState({ swipeLeftAction: 'none' }));
    expect(container.querySelector('.swipe-delete')).toBeNull();
    rerender(grid(true));
    expect(container.querySelector('.ios-delete')).toBeNull();
  } finally {
    act(() => useSettingsStore.setState({ swipeLeftAction, swipeRightAction }));
  }
});
