// @vitest-environment jsdom
// The phone's outbox and its own drafts, through the production bindings: a message the server
// refused is said and can be sent again or edited, and a saved draft is in Drafts and reopens.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { MailGrid } from '../../ui/workspace/MailGrid';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useViewStore } from '../../stores/viewStore';
import { registerComposeOpener } from '../../utils/composeOpener';
import { useScheduledStore } from '../../stores/scheduledStore';
import { composeData, saveDraft, scheduledData, submit } from '../compose';
import { connectPhone, reloadAccounts } from '../workspace';

vi.mock('../../services/transport', () => import('../transport'));
vi.mock('../../services/daemonClient', () => import('../transport'));

const current = mail.getState;
const DRAFT = 'drf_00000000000000ab';
const opened = vi.fn();
let calls = [];
let drafts = [];
let unsent = [];
const saved = { to: 'ann@x.test', cc: '', bcc: '', subject: 'Re: Plans', text: 'Yes\n\nOld words', from: 'me@x.test', inReplyTo: '<m@x>', references: '<m@x>',
  html: '<p><b>Yes</b></p><hr data-mailvault-quote="reply"><blockquote><p>Old words</p></blockquote>',
  attachments: [{ handle: 'h1', name: 'a.txt', size: 3, mime: 'text/plain' }] };

beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (command === 'daemon_rpc') {
      const { method, params } = args;
      calls.push([method, params]);
      if (method === 'mobile.folders.list') return { folders: [{ path: 'INBOX', name: 'Inbox' }, { path: 'Entwürfe', name: 'Entwürfe', specialUse: '\\Drafts' }] };
      if (method === 'mobile.messages.page') return { rows: [], total: 0, nextCursor: null };
      if (method === 'mobile.outbox.list') return unsent;
      if (method === 'mobile.compose.send') { unsent = [{ ...refused, id: 'out_2', state: 'queued', lastError: null, scheduledMs: 9e12 }]; return { id: 'out_2' }; }
      if (method === 'mobile.outbox.get') return { ...saved, id: params.id, accountId: 'a1', scheduledMs: 9e12, remindAfterDays: 3 };
      if (method === 'mobile.outbox.toDraft') { unsent = []; return { id: DRAFT }; }
      if (method === 'mobile.outbox.retry' || method === 'mobile.outbox.discard') { unsent = []; return {}; }
      if (method === 'mobile.drafts.list') return drafts;
      if (method === 'mobile.drafts.save') return { id: params.id || 'drf_new' };
      if (method === 'mobile.drafts.delete') { drafts = drafts.filter(d => d.id !== params.id); return { deleted: true }; }
      if (method === 'mobile.drafts.get') return { id: params.id, accountId: 'a1', to: 'ann@x.test', cc: 'c@x.test', bcc: '', subject: 'Half done',
        text: 'One <b>\nTwo', inReplyTo: '<m@x>', references: '<m@x>', from: 'me@x.test',
        attachments: [{ handle: 'h1', name: 'a.txt', size: 3, mime: 'text/plain' }] };
    }
    return invoke(command, args);
  };
  registerComposeOpener(opened);
  useMobileStore.setState({ init: vi.fn(), appState: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});

beforeEach(async () => {
  calls = [];
  opened.mockClear();
  drafts = [{ id: DRAFT, accountId: 'a1', to: 'ann@x.test', subject: 'Half done', updatedMs: 5000 },
    { id: 'drf_00000000000000ff', accountId: 'g1', to: '', subject: 'Other account', updatedMs: 6000 }];
  unsent = [];
  useMobileStore.setState({ outbox: [] });
  await reloadAccounts('a1');
});

const refused = { id: 'out_1', accountId: 'a1', to: 'bob@x.test', subject: 'Hi', state: 'failed', lastError: 'INVALID', scheduledMs: null, notBeforeMs: 0 };

it('says a message was not sent, and offers to send it again', async () => {
  unsent = [refused];
  useMobileStore.setState({ outbox: unsent });
  expect(current().outboxItems).toEqual([expect.objectContaining({ id: 'out_1', status: 'error', error: 'Not sent',
    composeState: { initialData: { subject: 'Hi', to: 'bob@x.test', _accountId: 'a1' } } })]);
  current().retryOutbox('out_1');
  await vi.waitFor(() => expect(calls).toContainEqual(['mobile.outbox.retry', { id: 'out_1' }]));
});

it('says when it was a recipient the server refused', async () => {
  useMobileStore.setState({ outbox: [{ ...refused, lastError: 'RECIPIENT_REFUSED' }] });
  expect(current().outboxItems[0].error).toBe('The server refused a recipient. Check the addresses, then retry.');
});

it('says a message may have gone out, and drops it on Discard', async () => {
  unsent = [{ ...refused, state: 'uncertain' }];
  useMobileStore.setState({ outbox: unsent });
  expect(current().outboxItems).toEqual([expect.objectContaining({ status: 'uncertain' })]);
  current().dismissOutbox('out_1');
  await vi.waitFor(() => expect(calls).toContainEqual(['mobile.outbox.discard', { id: 'out_1' }]));
});

it('opens a message that was not sent for editing, whole', async () => {
  unsent = [refused];
  useMobileStore.setState({ outbox: unsent });
  await current().outboxItems[0].edit();
  expect(calls).toContainEqual(['mobile.outbox.toDraft', { id: 'out_1' }]);
  expect(opened).toHaveBeenCalledWith({ initialData: expect.objectContaining({ _draftId: DRAFT, to: 'ann@x.test' }) });
});

it('shows nothing for a message that is waiting or on its way', () => {
  useMobileStore.setState({ outbox: [{ ...refused, state: 'queued' }, { ...refused, id: 'o2', state: 'sending' }] });
  expect(current().outboxItems).toEqual([]);
});

it('lists the account\'s saved drafts in its Drafts folder and opens one in Compose', async () => {
  expect(current().sortedEmails).toEqual([]);
  await current().activateAccount('a1', 'Entwürfe');
  expect(current().sortedEmails.map(r => r.subject)).toEqual(['Half done']);
  // The server has none of it: the row's mark says so.
  expect(current().sortedEmails[0].source).toBe('local-only');
  await current().selectEmail(current().sortedEmails[0]._accountId + ':Entwürfe:' + current().sortedEmails[0].uid);
  expect(current().selectedEmailId).toBeNull();
  expect(opened).toHaveBeenCalledWith({ initialData: expect.objectContaining({
    _accountId: 'a1', _fromAddress: 'me@x.test', _draftId: DRAFT, to: 'ann@x.test', cc: 'c@x.test', subject: 'Half done',
    body: 'One &lt;b&gt;<br>Two', inReplyTo: '<m@x>', references: '<m@x>',
    attachments: [expect.objectContaining({ handle: 'h1', filename: 'a.txt', size: 3, contentType: 'text/plain' })],
  }) });
  // Saved again, it is the same draft.
  await saveDraft({ draftId: DRAFT, revision: 2, accountId: 'a1', fromAddress: 'me@x.test', snapshot: { to: 'ann@x.test', text: 'x', attachments: [] } });
  expect(calls.findLast(([m]) => m === 'mobile.drafts.save')[1].id).toBe(DRAFT);
});

it.each([
  ['Ann Bee <ann@x.test>, "Doe, Jo" <jo@x.test>', 'To: Ann Bee, Doe, Jo'],
  ['ann@x.test', 'To: ann@x.test'],
  ['', '(no recipient)'],
])('says who a draft to "%s" is for', async (to, says) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  drafts = [{ ...drafts[0], to }];
  await current().activateAccount('a1', 'Entwürfe');
  render(createElement(MailGrid, { label: 'Drafts', rows: current().sortedEmails.map(email => ({ type: 'email', email })), rowKey: i => 'd' + i,
    selKey: e => e.uid, selected: new Set(), monthHeaders: new Set(), openEmail() {}, select() {} }));
  expect(screen.getByTestId('email-row').textContent).toContain(says);
  expect(screen.getByTestId('email-row').textContent).not.toContain('Unknown');
  cleanup();
  vi.unstubAllGlobals();
});

it('shows a draft saved while its folder is open', async () => {
  drafts = [];
  await current().activateAccount('a1', 'Entwürfe');
  expect(current().sortedEmails).toEqual([]);
  drafts = [{ id: 'drf_new', accountId: 'a1', to: '', subject: 'Fresh', updatedMs: 7000 }];
  await saveDraft({ draftId: 'ui-1', revision: 1, accountId: 'a1', fromAddress: 'me@x.test', snapshot: { to: '', text: 'x', attachments: [] } });
  await vi.waitFor(() => expect(current().sortedEmails.map(r => r.subject)).toEqual(['Fresh']));
});

it('deletes a draft on the phone, never on the server, with Undo', async () => {
  await current().activateAccount('a1', 'Entwürfe');
  const [row] = current().sortedEmails;
  const deleteIt = () => current().deleteMessages([{ key: 'a1:Entwürfe:' + row.uid }]);
  await deleteIt();
  expect(current().sortedEmails).toEqual([]);
  await current().runUndo();
  expect(current().sortedEmails.map(r => r.subject)).toEqual(['Half done']);
  await deleteIt();
  await current().activateAccount('a1', 'INBOX');
  await current().deleteMessages([]);
  await vi.waitFor(() => expect(calls).toContainEqual(['mobile.drafts.delete', { id: DRAFT }]));
  expect(calls.some(([m]) => m === 'mobile.actions.apply')).toBe(false);
});

// The engine says nothing like the daemon's `scheduled-send`: the badge kept its old count, and a
// message sent with Send now stayed in the folder with Send now still on it.
it('keeps the Scheduled folder in step with the outbox', async () => {
  const listed = () => useScheduledStore.getState().rows.map(r => r.id);
  await submit({ to: 'ann@x.test', body: 'x', _sendPlan: { kind: 'in' }, _scheduleDraft: { minutes: 5 } }, { id: 'a1', email: 'me@x.test' });
  await vi.waitFor(() => expect(listed()).toEqual(['out_2']));
  unsent = [];
  useMobileStore.setState({ outbox: [] });
  await vi.waitFor(() => expect(listed()).toEqual([]));
});

// A saved draft came back as one flat text: its quote was words to edit, its bold gone.
it('keeps a draft\'s formatting and its quote apart from its text', async () => {
  await saveDraft({ draftId: 'ui-9', revision: 1, accountId: 'a1', fromAddress: 'me@x.test', snapshot: { ...saved, attachments: [] } });
  expect(calls.findLast(([m]) => m === 'mobile.drafts.save')[1].html).toBe(saved.html);
  expect(composeData({ ...saved, id: DRAFT, accountId: 'a1' })).toMatchObject({ body: '<p><b>Yes</b></p>', _quotedHtml: '<p>Old words</p>', _forward: false });
  // Pictures in a quote can be megabytes: past a point the text alone is kept.
  await saveDraft({ draftId: 'ui-9', revision: 2, accountId: 'a1', fromAddress: 'me@x.test', snapshot: { ...saved, html: 'x'.repeat(2e6), attachments: [] } });
  expect(calls.findLast(([m]) => m === 'mobile.drafts.save')[1].html).toBeUndefined();
});

it('opens a scheduled message for editing, and sends the edit in its place', async () => {
  const data = await scheduledData({ id: 'out_2', accountId: 'a1', localTime: '2030-01-02T09:00', tz: 'Europe/Vilnius' });
  expect(calls).toContainEqual(['mobile.outbox.get', { id: 'out_2' }]);
  expect(data).toMatchObject({ to: 'ann@x.test', subject: 'Re: Plans', body: '<p><b>Yes</b></p>', _quotedHtml: '<p>Old words</p>',
    _baseline: { to: 'ann@x.test', subject: 'Re: Plans', body: '<p><b>Yes</b></p>' }, _remindDays: 3,
    _editScheduledId: 'out_2', _scheduleDraft: { localTime: '2030-01-02T09:00', tz: 'Europe/Vilnius' },
    _editScheduledRow: { accountId: 'a1', localTime: '2030-01-02T09:00', tz: 'Europe/Vilnius' } });
  expect(data.attachments).toEqual([expect.objectContaining({ handle: 'h1', filename: 'a.txt', isFromOriginal: true })]);
  // No draft of its own: closing it changes nothing.
  expect(data._draftId).toBeUndefined();
  await submit({ ...data, _sendPlan: { kind: 'at' } }, { id: 'a1', email: 'me@x.test' });
  expect(calls.findLast(([m]) => m === 'mobile.compose.send')[1]).toMatchObject({ replaces: 'out_2', subject: 'Re: Plans', remindAfterDays: 3 });
});
