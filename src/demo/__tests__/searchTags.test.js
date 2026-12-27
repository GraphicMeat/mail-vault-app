import { expect, it } from 'vitest';
import { createDemoBackend } from '../aria/backend';
import { searchDemoMail } from '../aria/mailSearch';

function workspace() {
  const backend = createDemoBackend();
  const call = (method, params) => backend.invoke('daemon_rpc', { method, params });
  return { backend, call };
}

it('returns tags in result order and evaluates the same tag intersection in saved views', async () => {
  const { backend, call } = workspace();
  const { messages, accounts } = backend.snapshot();
  const tags = await call('tags.list');
  const finance = tags.find(tag => tag.name === 'Finance').id;
  const client = tags.find(tag => tag.name === 'Clients').id;
  const { rows } = searchDemoMail(messages, {
    query: 'invoice',
    targets: accounts.map(({ id }) => ({ accountId: id, localMailboxes: ['INBOX'] })),
  });
  const { tags: lists } = await call('tags.for_messages', { items: rows });
  expect(rows.length).toBeGreaterThan(0);
  expect(lists.every(ids => ids.includes(finance))).toBe(true);
  const clients = rows.filter((_, i) => lists[i].includes(client));
  expect(clients.length).toBeGreaterThan(0);
  expect(clients.length).toBeLessThan(rows.length);
  const view = { id: 'bills', def: { query: 'invoice', tags: [finance, client] } };
  await call('views.save', { view });
  expect((await call('views.counts')).bills).toBe(clients.length);
  const hits = await call('views.evaluate', { viewId: 'bills' });
  expect(hits.rows.map(row => row.id).sort()).toEqual(clients.map(row => row.id).sort());
});

it('creates a tag once, scopes assignments per message, restores changes, and resets', async () => {
  const { backend, call } = workspace();
  const row = backend.snapshot().messages[0];
  const items = [row, { ...row, accountId: 'different' }, { ...row, mailbox: 'different' }];
  const tag = await call('tags.ensure', { name: 'Paid', color: '#318b87' });
  expect(await call('tags.ensure', { name: ' paid ' })).toEqual(tag);
  await call('tags.assign', { tagId: tag.id, items: [row] });
  const saved = backend.exportState();
  await call('tags.unassign', { tagId: tag.id, items: [row] });
  const assigned = async () => (await call('tags.for_messages', { items })).tags.map(ids => ids.includes(tag.id));
  expect(await assigned()).toEqual([false, false, false]);
  backend.restoreState(saved);
  expect(await assigned()).toEqual([true, false, false]);
  backend.reset();
  expect(await call('tags.list')).not.toContainEqual(tag);
});
