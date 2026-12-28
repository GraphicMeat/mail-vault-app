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

function Inbox({ editing, openEmail, ...props }) {
  const [selected, setSelected] = useState(new Set());
  return (
    <MailGrid
      label="Inbox"
      rows={rows}
      rowKey={(i) => 'mail-' + i}
      selKey={(e) => e.uid}
      selected={selected}
      editing={editing || selected.size > 0}
      monthHeaders={new Set()}
      openEmail={openEmail}
      select={(messages, checked) =>
        setSelected((previous) => {
          const next = new Set(previous);
          for (const m of messages) checked ? next.add(m.uid) : next.delete(m.uid);
          return next;
        })
      }
      {...props}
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

// "Mark what I'm reading" keeps the rest of the open message's thread light.
it('marks the rows of the open message\'s thread, and only those', () => {
  render(<MailGrid label="Inbox" rows={rows} rowKey={(i) => 'mail-' + i} selKey={(e) => e.uid} selected={new Set()}
    monthHeaders={new Set()} current={2} related={new Set([1, 3])} select={() => {}} />);
  const marks = screen.getAllByTestId('email-row').map((row) => [row.dataset.current, row.dataset.related]);
  expect(marks).toEqual([[undefined, 'true'], ['true', undefined], [undefined, 'true'], [undefined, undefined]]);
});

// The shared grid is the shipped list: a row on screen with no stored preview asks for one.
it('asks the daemon for the preview of a visible row that has none, and shows it', async () => {
  const { useMailStore } = await import('../../stores/mailStore');
  const client = await import('../../services/daemonClient');
  const call = vi.spyOn(client, 'daemonCall').mockImplementation(async (method, params) =>
    method === 'body.previews'
      ? { previews: params.items.map((i) => ({ ...i, text: 'Fetched preview ' + i.uid })) }
      : {},
  );
  useMailStore.setState({ activeAccountId: 'acc', activeMailbox: 'INBOX', unifiedInbox: false });
  try {
    render(<Inbox />);
    expect(await screen.findByText('Fetched preview 2')).toBeTruthy();
    const asks = call.mock.calls.filter(([m]) => m === 'body.previews').flatMap(([, p]) => p.items);
    expect(asks.map((i) => i.uid).sort()).toEqual([1, 2, 3, 4]);
    expect(asks[0]).toMatchObject({ accountId: 'acc', mailbox: 'INBOX' });
  } finally {
    call.mockRestore();
  }
});

// The reader showed a message's tags, its row in the shipped list did not.
it('shows the tags of a row', async () => {
  const { useMailStore } = await import('../../stores/mailStore');
  const { useTagStore, tagRowKey } = await import('../../stores/tagStore');
  const before = useTagStore.getState();
  useMailStore.setState({ activeAccountId: 'acc', activeMailbox: 'INBOX', unifiedInbox: false });
  useTagStore.setState({ tags: [{ id: 't1', name: 'Receipts' }], byRow: { [tagRowKey('acc', 'INBOX', 2)]: ['t1'] } });
  try {
    render(<Inbox />);
    expect(screen.getAllByTestId('email-row').map((row) => /Receipts/.test(row.textContent))).toEqual([false, true, false, false]);
  } finally {
    useTagStore.setState(before, true);
  }
});

// The state id is what end-to-end specs read: the drawing alone cannot tell server-only from archived.
it('names the copy state of each row on its custody icon', () => {
  const states = [
    { type: 'email', email: { ...rows[0].email, source: 'server' } },
    { type: 'email', email: { ...rows[1].email, source: 'local-only', isLocal: true, isArchived: true } },
  ];
  render(
    <MailGrid label="Inbox" rows={states} rowKey={(i) => 'mail-' + i} selKey={(e) => e.uid}
      selected={new Set()} monthHeaders={new Set()} />,
  );
  const ids = screen.getAllByTestId('msg-state-icon').map((icon) => icon.dataset.state);
  expect(ids[0]).toMatch(/^server-only/);
  expect(ids[1]).not.toMatch(/^server-only/);
});

// The legend's own marks: a last copy is not told from a vault copy by color alone, and the
// dot says the backup drive holds the message too.
it('draws a last copy with its own glyph, and the backup dot on a mirrored row', async () => {
  const { useMailStore } = await import('../../stores/mailStore');
  const before = useMailStore.getState();
  useMailStore.setState({
    activeAccountId: 'acc', activeMailbox: 'INBOX', unifiedInbox: false,
    backupConfigured: true, backedUpScopes: new Set(['acc:INBOX']), backedUpKeys: new Set(['acc:INBOX:1']),
  });
  try {
    const states = [
      { type: 'email', email: { ...rows[0].email, source: 'server' } },
      { type: 'email', email: { ...rows[1].email, source: 'local-only', isLocal: true, isArchived: true } },
      { type: 'email', email: { ...rows[2].email, isLocal: true, isArchived: true } },
    ];
    render(
      <MailGrid label="Inbox" rows={states} rowKey={(i) => 'mail-' + i} selKey={(e) => e.uid}
        selected={new Set()} monthHeaders={new Set()} />,
    );
    const [server, last, vault] = screen.getAllByTestId('msg-state-icon');
    expect(server.dataset.state).toBe('server-only-backed-up');
    expect(server.querySelector('[data-dot]')?.dataset.dot).toBe('filled');
    expect(last.querySelector('[data-dot]')).toBeNull();
    expect(last.querySelector('.lucide-cloud-off')).toBeTruthy();
    expect(vault.querySelector('.lucide-hard-drive')).toBeTruthy();
  } finally {
    useMailStore.setState(before, true);
  }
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

const pickedRows = () => screen.queryAllByRole('row', { selected: true }).map((row) => row.dataset.uid);
const face = (i) => screen.getAllByTestId('email-row')[i].querySelector('.ios-face');

// The list has no checkbox until something is ticked: shift-click has to start the selection itself.
it('shift-click selects from the open message to the clicked one, and opens nothing', () => {
  const open = vi.fn();
  render(<Inbox openEmail={open} current={1} />);
  fireEvent.click(face(2), { shiftKey: true });
  expect(pickedRows()).toEqual(['1', '2', '3']);
  expect(open).not.toHaveBeenCalled();
});

it('shift-click with nothing open or ticked selects the row, the next one fills the gap upward too', () => {
  render(<Inbox openEmail={vi.fn()} />);
  fireEvent.click(face(3), { shiftKey: true });
  expect(pickedRows()).toEqual(['4']);
  fireEvent.click(face(1), { shiftKey: true });
  expect(pickedRows()).toEqual(['2', '3', '4']);
});

// React Aria sees the drawn rows only: with the first row scrolled away it selected nothing.
it('shift-click selects the rows between when the first one is scrolled out of sight', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ type: 'email', email: { ...rows[0].email, uid: i + 1 } }));
  let start = 0;
  const virtualizer = {
    getTotalSize: () => many.length * 84,
    getVirtualItems: () => Array.from({ length: 10 }, (_, i) => ({ index: start + i, start: (start + i) * 84, size: 84 })),
  };
  const select = vi.fn();
  const grid = (selected) => <Inbox editing rows={many} virtualizer={virtualizer} selected={selected} select={select} />;
  const { rerender } = render(grid(new Set()));
  fireEvent.click(screen.getAllByRole('row')[2]);
  expect(select.mock.calls[0][0].map((m) => m.uid)).toEqual([3]);
  start = 100;
  rerender(grid(new Set([3])));
  fireEvent.click(face(0), { shiftKey: true });
  const [picked, on] = select.mock.calls[1];
  expect([picked.length, picked[0].uid, picked.at(-1).uid, on]).toEqual([99, 3, 101, true]);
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
    fireEvent.mouseEnter(face);
    setMarks({ tint: false, bar: true });
    expect(useAccountHoverStore.getState().accountId).toBeNull();
    expect(face.querySelector('.row-account-tint')).toBeNull();
    expect(face.querySelector('.row-account-bar')).toBeTruthy();
  } finally {
    setMarks(before);
  }
});

it('keeps the account bar on the row edge, left of the selection checkmark', async () => {
  const { useSettingsStore } = await import('../../stores/settingsStore');
  const { act } = await import('@testing-library/react');
  const before = useSettingsStore.getState().accountRowMarks;
  const email = { ...rows[0].email, _accountId: 'work', _accountEmail: 'work@example.test' };
  try {
    act(() => useSettingsStore.getState().setAccountRowMarks({ tint: true, bar: true }));
    const { container } = render(
      <MailGrid
        label="All Inboxes"
        rows={[{ email }]}
        rowKey={() => 'work:1'}
        selKey={(e) => e.uid}
        selected={new Set()}
        editing
        monthHeaders={new Set()}
        unifiedInbox
        accountColors={{ work: '#336699' }}
      />,
    );
    const face = container.querySelector('.ios-face');
    expect(face.querySelector('svg[aria-hidden]')).toBeTruthy();
    // Children of the face itself, not of the content the checkmark pushes aside.
    expect(container.querySelector('.row-account-bar').parentElement).toBe(face);
    expect(container.querySelector('.row-account-tint').parentElement).toBe(face);
  } finally {
    act(() => useSettingsStore.getState().setAccountRowMarks(before));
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

it('mounts only the scroll window, reuses overlapping rows and opens the correct UID after a jump', () => {
  const openEmail = vi.fn();
  const messages = Array.from({length: 7575}, (_, i) => ({ email: {
    ...rows[0].email, uid: i + 1, subject: 'Message ' + (i + 1),
  }}));
  const rowKey = vi.fn(i => 'mail-' + i);
  let start = 0;
  const virtualizer = {
    getTotalSize: () => messages.length * 84,
    getVirtualItems: () => Array.from({length: 16}, (_, offset) => ({
      index: start + offset, start: (start + offset) * 84, size: 84,
    })),
  };
  const grid = () => <MailGrid label="Inbox" rows={messages} rowKey={rowKey}
    selKey={e => e.uid} selected={new Set()} monthHeaders={new Set()}
    virtualizer={virtualizer} openEmail={openEmail} />;
  // Fail fast if the grid touches the whole mailbox before rendering.
  rowKey.mockImplementation(i => {
    if (i < start || i >= start + 16) throw new Error('offscreen row ' + i);
    return 'mail-' + i;
  });
  const { rerender } = render(grid());
  const second = screen.getAllByTestId('email-row')[1];
  start = 1;
  rerender(grid());
  expect(screen.getAllByTestId('email-row')[0]).toBe(second);
  start = 7559;
  rerender(grid());
  const visible = screen.getAllByTestId('email-row');
  expect(visible).toHaveLength(16);
  expect(visible[15].textContent).toContain('Message 7575');
  fireEvent.click(visible[15]);
  expect(openEmail).toHaveBeenCalledWith(7575, messages[7574].email);
});

it('dates a mail without a Date line by when it arrived', () => {
  rows[0].email.internalDate = '2025-08-01T10:00:00Z';
  try {
    render(<Inbox />);
    expect(screen.getAllByTestId('email-row')[0].textContent).toContain('2025');
  } finally { delete rows[0].email.internalDate; }
});

// The daemon's rows say hasAttachments; the grid read has_attachments only, so
// no desktop row ever showed the paperclip.
it.each(['hasAttachments', 'has_attachments'])('marks a mail with attachments (%s)', (field) => {
  render(<Inbox />);
  const plain = screen.getAllByTestId('email-row')[0].querySelectorAll('svg').length;
  cleanup();
  rows[0].email[field] = true;
  try {
    render(<Inbox />);
    expect(screen.getAllByTestId('email-row')[0].querySelectorAll('svg').length).toBe(plain + 1);
  } finally { delete rows[0].email[field]; }
});

it('names the recipients of a draft, and says when it has none yet', () => {
  Object.assign(rows[0].email, { _mailbox: 'Drafts', to: [{ name: 'Yoda', address: 'yoda@example.com' }] });
  try {
    render(<Inbox />);
    expect(screen.getAllByTestId('email-row')[0].textContent).toContain('To: Yoda');
    cleanup();
    rows[0].email.to = [];
    render(<Inbox />);
    expect(screen.getAllByTestId('email-row')[0].textContent).toContain('(no recipient)');
    expect(screen.getAllByTestId('email-row')[0].textContent).not.toContain('Sender');
  } finally { delete rows[0].email._mailbox; delete rows[0].email.to; }
});

// In Sent the sender is always you, so a row names who the mail went to.
it('names the recipients of a sent mail', () => {
  Object.assign(rows[0].email, { _mailbox: 'Sent', to: [{ name: 'Yoda', address: 'yoda@example.com' }, { address: 'leia@example.com' }] });
  try {
    render(<Inbox />);
    const [sent, received] = screen.getAllByTestId('email-row');
    expect(sent.textContent).toContain('To: Yoda, leia@example.com');
    expect(sent.textContent).not.toContain('Sender');
    expect(received.textContent).toContain('Sender');
    cleanup();
    delete rows[0].email.to;
    render(<Inbox />);
    expect(screen.getAllByTestId('email-row')[0].textContent).not.toContain('To:');
  } finally { delete rows[0].email._mailbox; delete rows[0].email.to; }
});

// Select mode unmounts the row's actions. Mounted again with the old point,
// the wheel opened by itself over the list.
it('forgets where a row was right-clicked once select mode starts', () => {
  const points = [];
  const grid = (editing) => (
    <MailGrid label="Inbox" rows={rows} rowKey={(i) => 'mail-' + i} selKey={(e) => e.uid} selected={new Set()}
      editing={editing} monthHeaders={new Set()}
      renderActions={([mail], id, point) => { if (mail.uid === 1) points.push(point); return null; }} />
  );
  const { rerender } = render(grid(false));
  fireEvent.contextMenu(screen.getByText('Message 1'), { clientX: 40, clientY: 50 });
  expect(points.at(-1)).toEqual({ x: 40, y: 50 });
  rerender(grid(true));
  points.length = 0;
  rerender(grid(false));
  expect(points.length).toBeGreaterThan(0);
  expect(points.every((point) => !point)).toBe(true);
});

// The row is where a warning is worth anything: before the message is open.
it('warns on the row of a tracker and of a Reply-To elsewhere, a thread for any of its messages', () => {
  const tracked = { ...rows[0].email, _trackerInfo: { count: 1, vendors: ['Mailchimp'] } };
  const reply = { ...rows[1].email, _replyToMismatch: { fromDomain: 'a.test', replyToDomain: 'b.test' } };
  const thread = { type: 'thread', thread: { threadId: 't', messageCount: 2, subject: 'Message 1', emails: [rows[2].email, tracked], lastEmail: rows[2].email, dateRange: { end: new Date(0) } } };
  render(<MailGrid label="Inbox" rows={[{ type: 'email', email: tracked }, { type: 'email', email: reply }, rows[3], thread]}
    rowKey={(i) => 'mail-' + i} selKey={(e) => e.uid} selected={new Set()} monthHeaders={new Set()} select={() => {}} />);
  const icons = screen.getAllByTestId('email-row').map((row) => ['tracker-alert-icon', 'reply-to-alert-icon']
    .map((id) => !!row.querySelector(`[data-testid="${id}"]`)));
  expect(icons).toEqual([[true, false], [false, true], [false, false], [true, false]]);
});
