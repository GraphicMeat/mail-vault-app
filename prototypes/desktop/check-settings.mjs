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
const first = b.accounts[0].id;
const second = b.accounts[1].id;
const p = { accountId: first };
const refresh = () => b.restoreState(b.exportState());
const rows = () => b.snapshot().messages;
const inbox = () => rows().filter((m) => m.accountId === first && m.mailbox === 'INBOX' && m.serverPresent);
const message = inbox()[0];

// Device and server-action previews are separate from the real IMAP queue.
assert.equal((await b.invoke('set_autostart', { enabled: true })).enabled, true);
assert.equal((await invoke('delete_queue.list'))[0].attempts, 2);
assert.equal((await invoke('delete_queue.run', { reason: 'manual' })).done, 1);
refresh();
assert.equal((await b.invoke('autostart_state')).enabled, true);
assert.deepEqual(await invoke('delete_queue.list'), []);

await invoke('storage_format_convert', { to: 'jmap', oldFiles: 'retire' });
await invoke('storage_format_pause');
refresh();
assert.equal((await invoke('storage_format_get')).migration.state, 'paused');
await invoke('storage_format_resume');
await invoke('storage_format_cancel');
assert.equal((await invoke('storage_format_get')).migration.state, 'cancelled');
await invoke('search_index_rebuild');
assert.equal((await invoke('search_index_status')).state, 'indexing');
await invoke('search_index_destroy');
assert.equal((await invoke('search_index_status')).state, 'off');

assert.equal((await invoke('pgp.list_keys')).keys.length, 1);
await assert.rejects(invoke('pgp.import_key', { armored: 'invalid' }), /NOT_A_KEY/);
const imported = await invoke('pgp.import_key', { armored: 'Sample key' });
assert.equal(imported.keys.length, 2);
const removed = await invoke('pgp.remove_key', { fingerprint: imported.keys[1].fingerprint });
assert.equal(removed.keys.length, 1);
await assert.rejects(invoke('smime.import_identity', { file: 'x', password: '' }), /SMIME_PASSWORD/);
assert.equal((await invoke('smime.import_identity', { file: 'x', password: 'sample' })).identities.length, 2);
assert.equal((await invoke('smime.remove_identity', { fingerprint: 'DEMOCERT1' })).identities.length, 1);
assert.equal((await invoke('smime.distrust_issuer', { fingerprint: 'DEMOISSUER', domain: 'sizzlemedia.co' })).issuers.length, 0);
assert.equal((await invoke('smime.set_prefs', { hideSubject: true, checkWithdrawn: false })).prefs.hideSubject, true);
const traffic = (await invoke('net.activity')).events;
assert.equal(
  (await invoke('net.summary')).sent,
  traffic.reduce((s, e) => s + e.bytesUp, 0),
);
const places = (await invoke('net.geo')).countries;
assert.equal(
  places.reduce((s, c) => s + c.connections, 0),
  traffic.length,
);
assert.equal(
  (await invoke('net.activity', { country: 'DE' })).events.length,
  places.find((c) => c.country === 'DE').connections,
);
await invoke('net.set_retention', { retention: 'day' });
refresh();
assert.ok((await invoke('net.activity')).events.length < traffic.length);

const field = { scope: first, id: 'test', name: 'Code', kind: 'text', options: [] };
await invoke('fields.save', { field });
await invoke('fields.reorder', { id: 'test', delta: -1 });
assert.equal((await invoke('fields.list', p)).at(-2).name, 'Code');
const [copy] = await invoke('fields.copy', { fieldIds: ['test'], accountId: second });
assert.equal(copy.scope, second);
assert.notEqual(copy.id, field.id);
await invoke('fields.set', { item: message, fieldId: 'test', value: 'Example' });
refresh();
const values = async () => (await invoke('fields.values', { items: [message] })).values[0];
assert.equal((await values()).test, 'Example');
assert.ok((await invoke('fields.option_usage', { fieldId: 'stage' })).pending > 0);
await invoke('fields.delete', { id: 'test' });
assert.equal((await values()).test, undefined);

const [rule] = await invoke('auto_tags.list');
const request = { ruleId: rule.id, accountId: first };
const tags = async () => (await invoke('tags.for_messages', { items: inbox() })).tags;
const before = await tags();
const preview = await invoke('auto_tags.preview', request);
assert.ok(preview.candidates.some((r) => r.matched));
assert.deepEqual(await tags(), before);
const batch = await invoke('auto_tags.backfill', request);
assert.ok(batch.assigned > 0);
assert.notDeepEqual(await tags(), before);
refresh();
assert.equal((await invoke('auto_tags.undo_backfill', batch)).removed, batch.assigned);
assert.deepEqual(await tags(), before);

const [sender] = await invoke('unsubscribe.senders', p);
await invoke('unsubscribe', { ...p, sender: sender.address });
assert.equal((await invoke('unsubscribe.history', p))[0].address, sender.address);
assert.equal((await invoke('unsubscribe.senders', p)).length, 0);
const [server, local] = await invoke('deleted.list');
await invoke('deleted.recover', { ids: [server.id], target: 'server' });
await invoke('deleted.recover', { ids: [local.id], target: 'local' });
assert.ok(inbox().some((m) => m.subject === server.row.subject));
assert.ok(rows().some((m) => m.subject === local.row.subject && m.vaultPresent && !m.serverPresent));
const deleted = await invoke('delete_queue.submit', { ...p, mailbox: 'INBOX', uids: [message.uid] });
assert.equal((await invoke('deleted.list')).length, 1);
const { restored } = await invoke('messages.restore', {
  items: deleted.landed.map((o) => ({ ...p, mailbox: 'INBOX', ...o })),
});
assert.ok(inbox().some((m) => m.messageId === message.messageId && m.uid === restored[0].newUid));
assert.equal((await invoke('deleted.list')).length, 0);
assert.equal((await invoke('bulk.status')).active, null);

const [due, waiting] = await invoke('follow_up.list');
assert.equal(due.state, 'due');
await invoke('follow_up.dismiss', { id: due.id });
const moving = inbox().find((m) => !m.vaultPresent);
const folder = await invoke('snooze.ensure_folder', { account: b.accounts[0] });
await invoke('imap_move_emails', { ...p, sourceMailbox: 'INBOX', targetMailbox: folder, uids: [moving.uid] });
await invoke('snooze.create', {
  ...p,
  mailbox: 'INBOX',
  snoozedMailbox: folder,
  uid: moving.uid,
  messageId: moving.messageId,
  wakeAt: waiting.remindAt,
});
assert.equal((await invoke('snooze.list')).length, 1);
await invoke('scheduled.demo_tick', { at: waiting.remindAt });
refresh();
assert.equal((await invoke('follow_up.list'))[0].state, 'due');
assert.equal((await invoke('snooze.list')).length, 0);
assert.ok(inbox().some((m) => m.messageId === moving.messageId));
// The preview stores only a sample choice. An incomplete copy never removes the host.
await assert.rejects(invoke('portable.create', { dest: 'Studio USB', passphrase: 'not a sample' }));
const sample = { drive: 'studio', password: '2', config: true, mail: false, remove: true };
assert.equal((await invoke('portable.preview.save', sample)).remove, false);
await invoke('portable.preview.save', { ...sample, mail: true });
refresh();
assert.equal((await invoke('portable.preview.get')).remove, true);
b.reset();
assert.equal(await invoke('portable.preview.get'), null);
assert.equal((await invoke('deleted.list')).length, 2);
console.log('Demo settings, fields, tags and background workflows passed.');
