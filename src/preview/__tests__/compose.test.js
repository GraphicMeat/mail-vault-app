// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { daemonCall as rpc } from '../../mobile/transport';
import { submit } from '../compose';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(async () => ({ id: 1 })), pickFiles: vi.fn(), openFile: vi.fn(), shareFile: vi.fn() }));
beforeEach(() => rpc.mockClear());

// What ComposeModal hands over (captureSnapshot): `_scheduleDraft` is always there, the picker's
// empty state until a time is picked. `_sendPlan` says whether the user armed one.
const snapshot = { to: 'billing@mock.test', subject: 'Re: Invoice', body: '<p>Thanks</p>',
  _sendPlan: null, _scheduleDraft: { localTime: '', tz: 'Europe/Vilnius' } };
const account = { id: 'a', email: 'luke@mock.test' };
const sent = () => rpc.mock.calls.find(([method]) => method === 'mobile.compose.send')[1];

it('sends now when no time was picked', async () => {
  await submit(snapshot, account);
  expect(sent()).toMatchObject({ accountId: 'a', to: 'billing@mock.test', text: 'Thanks' });
  expect(sent().sendAtMs).toBeUndefined();
});

it('sends now after a picked time was cleared', async () => {
  await submit({ ...snapshot, _scheduleDraft: { localTime: '2099-01-01T09:00', tz: 'Europe/Vilnius' } }, account);
  expect(sent().sendAtMs).toBeUndefined();
});

it('sends at the picked time', async () => {
  await submit({ ...snapshot, _sendPlan: { kind: 'at' }, _scheduleDraft: { localTime: '2099-01-01T09:00', tz: 'UTC' } }, account);
  expect(sent().sendAtMs).toBe(Date.UTC(2099, 0, 1, 9));
});

it('sends after the picked delay', async () => {
  const before = Date.now();
  await submit({ ...snapshot, _sendPlan: { kind: 'in', minutes: 5 }, _scheduleDraft: { minutes: 5 } }, account);
  expect(sent().sendAtMs).toBeGreaterThanOrEqual(before + 300000);
});
