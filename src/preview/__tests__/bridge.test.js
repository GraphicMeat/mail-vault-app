import { beforeEach, expect, it, vi } from 'vitest';
import { daemonCall as rpc } from '../../mobile/transport';
import { daemonCall } from '../transport';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), DaemonError: Error }));
beforeEach(() => rpc.mockReset());

// The desktop UI on the phone: each desktop call (as its store sends it) reaches the engine in the
// engine's shape, and the desktop gets the reply in its own shape back.
const item = { accountId: 'a', mailbox: 'INBOX', uid: 7, messageId: '<m@x>' };
const engineItem = { accountId: 'a', folder: 'INBOX', uid: 7 };
const cases = [
  // [desktop method, desktop params, engine method, engine params, engine reply, desktop reply]
  ['tags.list', {}, 'mobile.tags.list', {}, { tags: [{ id: 't' }] }, [{ id: 't' }]],
  ['tags.assign', { tagId: 't', items: [item] }, 'mobile.tags.assign', { tagId: 't', items: [engineItem] }, { ok: true }, { ok: true }],
  ['tags.unassign', { tagId: 't', items: [item] }, 'mobile.tags.unassign', { tagId: 't', items: [engineItem] }, { ok: true }, { ok: true }],
  ['tags.for_messages', { items: [item] }, 'mobile.tags.forMessages', { items: [engineItem] }, { a: 1 }, { a: 1 }],
  ['fields.list', { accountId: 'a' }, 'mobile.fields.list', { accountId: 'a' }, { fields: [{ id: 'f' }] }, [{ id: 'f' }]],
  ['fields.values', { items: [item] }, 'mobile.fields.values', { items: [engineItem] }, { v: 1 }, { v: 1 }],
  ['fields.set', { item, fieldId: 'f', value: 'x' }, 'mobile.fields.set', { item: engineItem, fieldId: 'f', value: 'x' }, { ok: true }, { ok: true }],
  ['fields.option_usage', { fieldId: 'f' }, 'mobile.fields.optionUsage', { fieldId: 'f' }, { usage: { o: 2 } }, { o: 2 }],
  ['fields.save', { field: { id: 'f' } }, 'mobile.fields.save', { field: { id: 'f' } }, { field: { id: 'f', n: 1 } }, { id: 'f', n: 1 }],
  ['fields.copy', { fieldIds: ['f'], accountId: 'a' }, 'mobile.fields.copy', { fieldIds: ['f'], accountId: 'a' }, { fields: [{ id: 'g' }] }, [{ id: 'g' }]],
  ['people.get', { id: 'p' }, 'mobile.people.get', { id: 'p' }, { person: { id: 'p', displayName: 'Ada' } }, { id: 'p', displayName: 'Ada' }],
  ['people.update', { id: 'p', patch: { org: 'X' } }, 'mobile.people.update', { id: 'p', patch: { org: 'X' } }, { person: { id: 'p' } }, { id: 'p' }],
  ['auto_tags.list', {}, 'mobile.autoTags.list', {}, { rules: [{ id: 'r' }] }, [{ id: 'r' }]],
  ['auto_tags.create', { rule: { name: 'n' } }, 'mobile.autoTags.create', { rule: { name: 'n' } }, { rule: { id: 'r' }, rules: [] }, { id: 'r' }],
  ['auto_tags.update', { id: 'r', rule: { name: 'n' } }, 'mobile.autoTags.update', { id: 'r', rule: { name: 'n' } }, { rule: { id: 'r' }, rules: [] }, { id: 'r' }],
  ['auto_tags.preview', { accountId: 'a', provider: null, limit: 5, ruleId: 'r' }, 'mobile.autoTags.preview', { accountId: 'a', limit: 5, ruleId: 'r' }, { candidates: [] }, { candidates: [] }],
  ['auto_tags.backfill', { ruleId: 'r', accountId: 'a', provider: null, limit: 5 }, 'mobile.autoTags.backfill', { ruleId: 'r', accountId: 'a', limit: 5 }, { batchId: 'b' }, { batchId: 'b' }],
  ['views.suggest_senders', { prefix: 'a', accounts: ['a'], limit: 8 }, 'mobile.views.suggestSenders', { prefix: 'a', accounts: ['a'], limit: 8 }, { senders: [{ address: 'x' }] }, [{ address: 'x' }]],
  ['views.suggest_terms', { prefix: 'a', accounts: ['a'], offset: 0, limit: 20 }, 'mobile.views.suggestTerms', { prefix: 'a', accounts: ['a'], offset: 0, limit: 20 }, { terms: [{ term: 'x' }] }, [{ term: 'x' }]],
  ['follow_up.list', {}, 'mobile.followup.list', {}, { items: [{ id: 'f' }] }, [{ id: 'f' }]],
  ['follow_up.dismiss', { id: 'f' }, 'mobile.followup.dismiss', { id: 'f' }, { id: 'f' }, { id: 'f' }],
  ['follow_up.mark_seen', { id: 'f', seen: true }, 'mobile.followup.seen', { id: 'f' }, { id: 'f' }, { id: 'f' }],
  ['notes.set_done', { copies: [engineItem], done: true }, 'mobile.notes.setDone', { items: [engineItem], done: true }, { ok: true }, { ok: true }],
  ['net.activity', { sinceMs: 5, account: 'a' }, 'mobile.netActivity.list', { sinceMs: 5, account: 'a' }, { events: [1], countries: [2], summary: { n: 3 }, retention: 'week' }, { events: [1] }],
  ['net.geo', { sinceMs: 5 }, 'mobile.netActivity.list', { sinceMs: 5 }, { events: [1], countries: [2], summary: { n: 3 }, retention: 'week' }, { countries: [2] }],
  ['net.summary', { sinceMs: 5 }, 'mobile.netActivity.list', { sinceMs: 5 }, { events: [1], countries: [2], summary: { n: 3 }, retention: 'week' }, { n: 3 }],
  ['net.retention', undefined, 'mobile.netActivity.list', {}, { events: [], countries: [], summary: {}, retention: 'week' }, { retention: 'week' }],
  ['net.set_retention', { retention: 'day' }, 'mobile.netActivity.setRetention', { retention: 'day' }, { retention: 'day' }, { retention: 'day' }],
];

it.each(cases)('%s reaches the engine in its shape and answers in the desktop shape', async (method, params, engineMethod, engineParams, engineReply, desktopReply) => {
  rpc.mockResolvedValueOnce(engineReply);
  expect(await daemonCall(method, params)).toEqual(desktopReply);
  expect(rpc).toHaveBeenCalledWith(engineMethod, engineParams);
});

it('people.create sends the name and addresses, then the rest as an update, and answers the card', async () => {
  rpc.mockResolvedValueOnce({ id: 'p', person: { id: 'p' } }).mockResolvedValueOnce({ person: { id: 'p', org: 'X' } });
  const card = await daemonCall('people.create', { displayName: 'Ada', emails: ['a@x'], phones: [], org: 'X', notes: '' });
  expect(rpc).toHaveBeenNthCalledWith(1, 'mobile.people.create', { displayName: 'Ada', emails: ['a@x'] });
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.people.update', { id: 'p', patch: { phones: [], org: 'X', notes: '' } });
  expect(card).toEqual({ id: 'p', org: 'X' });
});

it('follow_up.mark_announced asks nothing: the engine marks what it lists', async () => {
  await daemonCall('follow_up.mark_announced', { id: 'f' });
  expect(rpc).not.toHaveBeenCalled();
});
