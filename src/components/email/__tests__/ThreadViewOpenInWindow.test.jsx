// @vitest-environment jsdom
// "Open in new window" on one message of a conversation: a plain-text message
// has no HTML body, and an embedded picture is only an attachment until its
// cid: address is replaced.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';

const { bodies } = vi.hoisted(() => ({ bodies: new Map() }));
vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: options => ({
  scrollToIndex: vi.fn(), getOffsetForIndex: index => [index * 72, 'start'], measure: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 144,
  getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: options.getItemKey(index), start: index * 72 })),
}) }));
vi.mock('../../../hooks/useChatBodyLoader', async () => {
  const { emailKey } = await import('../../../stores/slices/unifiedHelpers');
  return { emailKey, useChatBodyLoader: () => ({ bodiesMapRef: { current: bodies }, registerListener: () => () => {} }) };
});
vi.mock('../EmailActionBar', () => ({ EmailActionBar: ({ email, onOpenInWindow }) => <button onClick={onOpenInWindow}>open {email.uid}</button> }));

const { ThreadView } = await import('../ThreadView');
const { emailKey } = await import('../../../stores/slices/unifiedHelpers');

const mail = (uid, body) => ({
  uid, _mailbox: 'INBOX', _accountId: 'acct', date: `2026-09-0${uid}T10:00:00Z`, subject: 'Lunch', flags: ['\\Seen'],
  from: { name: 'Ann', address: 'ann@example.com' }, to: [{ address: 'me@example.com' }], messageId: `<m${uid}@x>`, attachments: [], ...body,
});
afterEach(() => { cleanup(); bodies.clear(); delete window.__TAURI__; });

it.each([
  ['a plain-text message', { text: 'Boil <water>.' }, ['Boil &lt;water&gt;.']],
  ['a message with an embedded picture', {
    html: '<p>Look <img src="cid:pic1"></p>',
    attachments: [{ contentId: '<pic1>', contentType: 'image/png', content: 'AAAA' }],
  }, ['data:image/png;base64,AAAA']],
])('opens %s', async (_name, body, expected) => {
  const email = mail(2, body);
  bodies.set(emailKey(email), { status: 'loaded', email });
  const invoke = vi.fn(async () => {});
  render(<ThreadView thread={{ threadId: 't', subject: 'Lunch', emails: [mail(1, { text: 'Hi' }), email], messageCount: 2 }} />);
  window.__TAURI__ = { core: { invoke } };
  fireEvent.click(await screen.findByText('open 2'));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('open_email_window', expect.anything()));
  const { html } = invoke.mock.calls.find(([c]) => c === 'open_email_window')[1];
  for (const part of expected) expect(html).toContain(part);
});
