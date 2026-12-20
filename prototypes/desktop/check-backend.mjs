// Exercise only the local adapter with the same five-account profile as the browser.
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const result = await build({
  entryPoints: ['prototypes/desktop/backend.js'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  plugins: [
    {
      name: 'profile',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/workspaceProfile\.js$/ }, () => ({
          path: resolve('prototypes/desktop/profile.js'),
        }));
      },
    },
  ],
});
const { createDemoBackend } = await import(
  'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
);
const b = createDemoBackend({ initialSettings: { 'mailvault-settings': { state: {} } } });
const invoke = (method, params = {}) => b.invoke('daemon_rpc', { method, params });
const refresh = () => b.restoreState(b.exportState());
const accounts = b.accounts.map((a) => ({ accountId: a.id, address: a.email, aliases: [] }));
assert.equal(accounts.length, 5);
const notes = async () => (await invoke('notes.list', { accounts })).cards;
const cards = await notes();
assert.equal(cards.length, 8);
const c = cards[0];
assert.ok((await b.invoke('imap_get_email', c.copies[0])).email.subject.includes(c.subject));
await invoke('notes.set_done', { copies: c.copies, done: true });
refresh();
assert.equal((await notes()).length, 7);
assert.equal((await invoke('tags.for_messages', { items: c.copies })).tags[0].length, 1);
await invoke('notes.set_done', { copies: c.copies, done: false });
assert.equal((await notes()).length, 8);
const under = await invoke('people.list');
assert.equal(under.total, 10);
const { id } = under.items.find((c) => c.displayName === 'Ida Marsh');

const msgs = await invoke('people.messages', { id, limit: 10 });
assert.equal(msgs.items.length, 10);
assert.ok(msgs.next);
assert.notEqual((await invoke('people.messages', { id, after: msgs.next })).items[0].uid, msgs.items[0].uid);
const created = await invoke('people.create', { displayName: 'Test', emails: ['Test@example.com'] });
await invoke('people.update', { id: created.id, patch: { vip: true, displayName: 'Tester' } });
refresh();
assert.equal(
  (await invoke('people.owners', { addresses: ['Test@example.com'] }))['test@example.com'].favorite,
  true,
);
const merge = await invoke('people.merge', { ids: [id, created.id], keepId: id });
refresh();
assert.equal(merge.emails.length, 2);
await invoke('people.undo');
assert.equal((await invoke('people.get', { id })).emails.length, 1);
const candidates = await invoke('people.review.list');
assert.ok(candidates.length);
const accepted = await invoke('people.review.accept', { items: candidates.slice(0, 2) });
assert.equal(accepted.ids.length, 2);
assert.equal((await invoke('people.review.list')).length, candidates.length - 2);
const senders = await invoke('people.senders');
assert.ok(senders.total > 10);

const newTag = await invoke('tags.ensure', { name: 'My tag', color: '#abcdef' });
assert.equal((await invoke('tags.assign', { tagId: newTag.id, items: c.copies })).count, 1);
refresh();
assert.deepEqual((await invoke('tags.for_messages', { items: c.copies })).tags, [[newTag.id]]);
await invoke('tags.delete', { id: newTag.id });
assert.deepEqual((await invoke('tags.for_messages', { items: c.copies })).tags, [[]]);
assert.equal((await invoke('views.list')).length, 2);
b.reset();
assert.equal((await notes()).length, 8);
assert.equal((await invoke('people.list')).total, 10);
assert.equal((await invoke('tags.list')).length, 3);

{
  const list = () => invoke('scheduled.list');
  const [one, two] = await list();
  assert(one.fireAt > Date.now());
  await invoke('scheduled.update', { id: one.id, fireAt: two.fireAt, tz: two.tz, localTime: two.localTime });
  refresh();
  assert((await list()).every((r) => r.fireAt === two.fireAt));
  const created = await invoke('scheduled.create', {
    accountId: one.accountId,
    email: { to: 'demo@example.com', subject: 'New schedule' },
    fireAt: two.fireAt,
    tz: two.tz,
    localTime: two.localTime,
  });
  const read = (row) => b.invoke('maildir_read', row);
  assert.equal((await read(created)).subject, 'New schedule');
  assert.equal((await list()).length, 3);
  await invoke('scheduled.cancel', { id: created.id });
  const count = b.snapshot().messages.length;
  await invoke('scheduled.send_now', { id: one.id });
  assert.equal(b.snapshot().messages.length, count + 1);
  assert.equal(b.snapshot().messages.at(-1).subject, 'Final print proof');
  refresh();
  assert.equal((await list()).length, 1);
  b.reset();
  assert.equal((await list()).length, 2);
}
console.log('Demo contacts, notes, tags and scheduled drafts passed.');

{
  const list = () => invoke('scheduled.list');
  const [one, two] = await list();
  const copies = () => b.snapshot().messages.filter((m) => m.subject === 'Final print proof').length;
  const before = copies();
  assert.equal(await invoke('scheduled.demo_tick', { at: one.fireAt - 1 }), 0);
  assert.equal(await invoke('scheduled.demo_tick', { at: one.fireAt, outcome: 'failed' }), 1);
  refresh();
  assert.equal((await list())[0].status, 'failed');
  assert.equal(await invoke('scheduled.demo_tick', { at: one.fireAt }), 0);
  assert.equal(copies(), before);
  await invoke('scheduled.send_now', { id: one.id });
  assert.equal(copies(), before + 1);
  assert.equal(await invoke('scheduled.demo_tick', { at: two.fireAt, outcome: 'uncertain' }), 1);
  assert.equal((await list())[0].status, 'uncertain');
  await invoke('scheduled.cancel', { id: two.id });
  assert.equal((await list()).length, 0);
  assert.equal(
    (await invoke('scheduled.suggest_tz', { address: 'ida.marsh@fastmail.example' })).rememberedTz,
    'Europe/Copenhagen',
  );
  assert.equal((await invoke('ai.generate', { noMailContent: true })).simulated, true);
  await assert.rejects(
    invoke('ai.generate', { provider: { type: 'endpoint', url: 'https://offline.example' } }),
    /offline/,
  );
  console.log('Clock, send failure, retry, uncertain delivery, time zones and AI tests passed.');
}
