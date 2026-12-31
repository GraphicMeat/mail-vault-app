import { beforeEach, expect, it, vi } from 'vitest';
import { zonedTimeToEpoch } from '../../utils/scheduledTime';
import { daemonCall as rpc, listen } from '../../mobile/transport';
import { emit } from '@tauri-apps/api/event';
import { daemonCall, phonePath } from '../transport';
import { hidden, rowId } from '../waiting';

// As vite.mobile.config.js ports it.
vi.mock('../../services/transport.js', () => import('../transport'));
vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), listen: vi.fn(), DaemonError: Error }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(async () => {}) }));
// The desktop UI's record of the user's AI review (aiSettings.endpointConsented).
const aiSettings = { endpointConsented: false };
vi.mock('../../stores/settingsStore', () => ({ useSettingsStore: { getState: () => ({ aiSettings }) } }));
beforeEach(() => { rpc.mockReset(); aiSettings.endpointConsented = false; });

// The desktop UI on the phone: each desktop call (as its store sends it) reaches the engine in the
// engine's shape, and the desktop gets the reply in its own shape back.
const item = { accountId: 'a', mailbox: 'INBOX', uid: 7, messageId: '<m@x>' };
const engineItem = { accountId: 'a', folder: 'INBOX', uid: 7 };
const cases = [
  // [desktop method, desktop params, engine method, engine params, engine reply, desktop reply]
  ['transfer.settings_qr', { password: 'p', bundle: { accounts: [] } }, 'mobile.transfer.settingsQr', { password: 'p', bundle: { accounts: [] } }, { ok: true, frames: ['<svg>'], count: 1, leftOut: [] }, { ok: true, frames: ['<svg>'], count: 1, leftOut: [] }],
  ['transfer.settings_open', { password: 'p', frames: ['f'] }, 'mobile.transfer.settingsOpen', { password: 'p', frames: ['f'] }, { ok: true, bundle: { theme: 'dark' } }, { theme: 'dark' }],
  ['transfer.apply_config', { appConfig: {}, accountMap: { t: 'h' } }, 'mobile.transfer.applyConfig', { appConfig: {}, accountMap: { t: 'h' } }, { viewIds: {} }, { viewIds: {} }],
  ['tags.list', {}, 'mobile.tags.list', {}, { tags: [{ id: 't' }] }, [{ id: 't' }]],
  // Read source: the engine asks the server for the whole message (the phone keeps no file).
  ['maildir_read_raw_source', { accountId: 'a', mailbox: 'INBOX', uid: 7 }, 'mobile.message.raw', engineItem, { b64: 'RnJvbQ==' }, 'RnJvbQ=='],
  ['imap_find_message_id', { account: { id: 'a' }, messageId: '<m@x>', stopOnFirst: false }, 'mobile.messages.find', { accountId: 'a', messageId: '<m@x>' }, { found: [{ folder: 'INBOX', uid: 7 }] }, { found: [{ mailbox: 'INBOX', uid: 7 }] }],
  ['tags.assign', { tagId: 't', items: [item] }, 'mobile.tags.assign', { tagId: 't', items: [engineItem] }, { ok: true }, { ok: true }],
  ['tags.unassign', { tagId: 't', items: [item] }, 'mobile.tags.unassign', { tagId: 't', items: [engineItem] }, { ok: true }, { ok: true }],
  ['tags.for_messages', { items: [item] }, 'mobile.tags.forMessages', { items: [engineItem] }, { a: 1 }, { a: 1 }],
  // Flags: the engine's own actions, which it journals and sends for every account kind.
  ['imap_set_flags', { account: { id: 'a' }, uid: 7, mailbox: 'INBOX', flags: ['\\Seen'], action: 'remove' }, 'mobile.actions.apply', { accountId: 'a', folder: 'INBOX', uids: [7], kind: 'unseen' }, { queued: 1, skipped: [] }, { success: true, done: [7], skipped: [] }],
  ['imap_set_flags_batch', { account: { id: 'a' }, uids: [7, 8], mailbox: 'INBOX', flags: ['\\Flagged'], action: 'add' }, 'mobile.actions.apply', { accountId: 'a', folder: 'INBOX', uids: [7, 8], kind: 'flag' }, { queued: 1, skipped: [8] }, { success: true, done: [7], skipped: [] }],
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
  ['auto_tags.backfill', { ruleId: 'r', accountId: 'a', provider: null, limit: 5 }, 'mobile.autoTags.backfill', { ruleId: 'r', accountId: 'a', limit: 5 }, { batchId: 'b' }, { batchId: 'b', done: false }],
  ['views.suggest_senders', { prefix: 'a', accounts: ['a'], limit: 8 }, 'mobile.views.suggestSenders', { prefix: 'a', accounts: ['a'], limit: 8 }, { senders: [{ address: 'x' }] }, [{ address: 'x' }]],
  ['views.suggest_terms', { prefix: 'a', accounts: ['a'], offset: 0, limit: 20 }, 'mobile.views.suggestTerms', { prefix: 'a', accounts: ['a'], offset: 0, limit: 20 }, { terms: [{ term: 'x' }] }, [{ term: 'x' }]],
  // Data Usage: the limits as the engine enforces them. The phone keeps no download mode (`fetch`).
  ['policy.accounts', { accounts: [{ id: 'a', imapHost: 'h' }] }, 'mobile.dataUsage.get', {}, { accounts: [{ accountId: 'a', limits: { gmail: true }, today: { down: 1, up: 0 } }] }, { accounts: { a: { fetch: null, transfer: { gmail: true } } } }],
  ['follow_up.list', {}, 'mobile.followup.list', {}, { items: [{ id: 'f' }] }, [{ id: 'f' }]],
  ['follow_up.dismiss', { id: 'f' }, 'mobile.followup.dismiss', { id: 'f' }, { id: 'f' }, { id: 'f' }],
  ['follow_up.mark_seen', { id: 'f', seen: true }, 'mobile.followup.seen', { id: 'f' }, { id: 'f' }, { id: 'f' }],
  // A note card in the daemon's words: the board opens, stars and deletes a copy by its `mailbox`.
  ['notes.list', { accounts: [] }, 'mobile.notes.list', {},
    { cards: [{ key: 'k', subject: 's', dateMs: 1700000000500, starred: true, copies: [engineItem], row: { uid: 7, folder: 'INBOX' } }] },
    { cards: [{ key: 'k', subject: 's', date: 1700000000, starred: true, copies: [{ accountId: 'a', mailbox: 'INBOX', uid: 7 }] }] }],
  ['notes.set_done', { copies: [engineItem], done: true }, 'mobile.notes.setDone', { items: [engineItem], done: true }, { ok: true }, { ok: true }],
  ['net.activity', { sinceMs: 5, account: 'a' }, 'mobile.netActivity.list', { sinceMs: 5, account: 'a' }, { events: [1], countries: [2], summary: { n: 3 }, retention: 'week' }, { events: [1] }],
  ['net.geo', { sinceMs: 5 }, 'mobile.netActivity.list', { sinceMs: 5 }, { events: [1], countries: [2], summary: { n: 3 }, retention: 'week' }, { countries: [2] }],
  ['net.summary', { sinceMs: 5 }, 'mobile.netActivity.list', { sinceMs: 5 }, { events: [1], countries: [2], summary: { n: 3 }, retention: 'week' }, { n: 3 }],
  ['net.retention', undefined, 'mobile.netActivity.list', {}, { events: [], countries: [], summary: {}, retention: 'week' }, { retention: 'week' }],
  ['net.set_retention', { retention: 'day' }, 'mobile.netActivity.setRetention', { retention: 'day' }, { retention: 'day' }, { retention: 'day' }],
  ['people.contacts.top', { accountIds: ['a'], ownAddresses: ['me@x'], accountId: null, limit: 50 }, 'mobile.contacts.top', { accountId: null, limit: 50 }, { latest: [{ address: 'x' }], popular: [] }, { latest: [{ address: 'x' }], popular: [] }],
  ['tags.ensure', { name: 'n', color: '' }, 'mobile.tags.create', { name: 'n', color: '' }, { tag: { id: 't' }, tags: [] }, { id: 't' }],
  ['tags.rename', { id: 't', name: 'n' }, 'mobile.tags.update', { id: 't', name: 'n' }, { tags: [] }, null],
  ['tags.set_color', { id: 't', color: '#aabbcc' }, 'mobile.tags.update', { id: 't', color: '#aabbcc' }, { tags: [] }, null],
  ['insights.aggregate', { buildId: 'b', query: { q: 1 } }, 'mobile.insights.query', { query: { q: 1 } }, { totals: {} }, { ok: true, result: { totals: {} } }],
  ['insights.messages', { buildId: 'b', query: { q: 1 }, selection: { s: 1 } }, 'mobile.insights.messages', { query: { q: 1 }, selection: { s: 1 } }, [{ key: 'k' }], { ok: true, messages: [{ key: 'k' }] }],
  ['ai.set_endpoint_key', { key: 'k' }, 'mobile.ai.setKey', { key: 'k' }, { hasKey: true }, { stored: true }],
  ['unsubscribe', { accountId: 'a', sender: 'n@x', name: 'N', listUnsubscribe: '<https://u>', listUnsubscribePost: null, authenticationResults: null, accountEmail: 'me@x' }, 'mobile.unsubscribe.run', { accountId: 'a', address: 'n@x' }, { method: 'browser', status: 'opened', url: 'https://u', oneClickError: null }, { method: 'browser', status: 'opened', url: 'https://u', oneClickError: null }],
  ['logs.set_verbosity', { verbosity: 'verbose' }, 'mobile.prefs.set', { logVerbosity: 'verbose' }, { logVerbosity: 'verbose' }, { ok: true }],
  ['body.info', {}, 'mobile.tracking.stats', {}, { messages: 1, pixels: 2, top: [], patterns: 9 }, { trackerPatterns: 9 }],
  ['pgp.list_keys', {}, 'mobile.pgp.listKeys', {}, { keys: [{ fingerprint: 'F' }] }, { keys: [{ fingerprint: 'F' }] }],
  ['pgp.import_key', { armored: 'A', passphrase: '' }, 'mobile.pgp.importKey', { armored: 'A', passphrase: '' }, { keys: [{ fingerprint: 'F' }] }, { keys: [{ fingerprint: 'F' }] }],
  ['pgp.remove_key', { fingerprint: 'F' }, 'mobile.pgp.removeKey', { fingerprint: 'F' }, { keys: [] }, { keys: [] }],
  ['smime.list', {}, 'mobile.smime.list', {}, { identities: [], contacts: [] }, { identities: [], contacts: [] }],
  ['smime.check', { from: 'me@x.test', to: ['a@x.test'] }, 'mobile.smime.check', { from: 'me@x.test', to: ['a@x.test'] }, { canSign: true, canEncrypt: true, missing: [] }, { canSign: true, canEncrypt: true, missing: [] }],
  ['smime.import_identity', { file: 'QQ==', password: 'p' }, 'mobile.smime.importIdentity', { file: 'QQ==', password: 'p' }, { identities: [], contacts: [] }, { identities: [], contacts: [] }],
  ['smime.remove_identity', { fingerprint: 'F' }, 'mobile.smime.removeIdentity', { fingerprint: 'F' }, { identities: [], contacts: [] }, { identities: [], contacts: [] }],
  ['smime.import_contact', { file: 'QQ==' }, 'mobile.smime.importContact', { file: 'QQ==' }, { identities: [], contacts: [] }, { identities: [], contacts: [] }],
  ['smime.trust_issuer', { issuer: 'QQ==', signer: 'Qg==', domain: 'x.test' }, 'mobile.smime.trustIssuer', { issuer: 'QQ==', signer: 'Qg==', domain: 'x.test' }, { issuers: [] }, { issuers: [] }],
  ['smime.distrust_issuer', { fingerprint: 'F', domain: 'x.test' }, 'mobile.smime.distrustIssuer', { fingerprint: 'F', domain: 'x.test' }, { issuers: [] }, { issuers: [] }],
  ['smime.set_prefs', { hideSubject: true, checkWithdrawn: false }, 'mobile.smime.setPrefs', { hideSubject: true, checkWithdrawn: false }, { prefs: {} }, { prefs: {} }],
  ['smime.withdrawn', { chain: ['QQ=='] }, 'mobile.smime.withdrawn', { chain: ['QQ=='] }, { state: 'good' }, { state: 'good' }],
  ['smime.remove_contact', { fingerprint: 'F' }, 'mobile.smime.removeContact', { fingerprint: 'F' }, { identities: [], contacts: [] }, { identities: [], contacts: [] }],
  ['deleted.discard', { ids: ['d'] }, 'mobile.deleted.discard', { ids: ['d'] }, { removed: 1 }, { discarded: 1 }],
  ['deleted.recover', { ids: ['d', 'e'], target: 'server' }, 'mobile.deleted.recover', { ids: ['d', 'e'] }, { queued: [{ id: 'd', seq: 3 }], failed: [{ id: 'e', error: 'deletedBin.recoverFailed' }] }, { recovered: [{ id: 'd' }], failed: [{ id: 'e', error: 'deletedBin.recoverFailed' }] }],
  ['folders.status', { op: 'invalidate', accountId: 'a' }, undefined, undefined, undefined, { invalidated: true }],
  // The engine keeps every secret: the desktop's keychain read finds none and asks nothing.
  ['credentials.get', {}, undefined, undefined, undefined, { status: 'empty', credentials: {} }],
  // The onboarding lessons: `state` is the facts lifecycle.sync sends too.
  ['lifecycle.deliver_tip', { n: 2, state: { tips: true } }, 'mobile.lifecycle.deliverTip', { n: 2, state: { tips: true } }, { id: 'tip:2', rows: [] }, { id: 'tip:2', rows: [] }],
  ['lifecycle.reset_tips', {}, 'mobile.lifecycle.resetTips', {}, { ok: true }, { ok: true }],
  // The people family: the engine answers the daemon's shapes; the user's own addresses are the engine's.
  ['people.contacts.search', { accountIds: ['a'], ownAddresses: ['me@x'], query: 'an', boostAccountId: null, limit: 6 }, 'mobile.people.contacts.search', { accountIds: ['a'], query: 'an', boostAccountId: null, limit: 6 }, [{ address: 'an@x' }], [{ address: 'an@x' }]],
  ['people.contacts.names', { accountIds: ['a'] }, 'mobile.people.contacts.names', { accountIds: ['a'] }, ['Ann'], ['Ann']],
  ['people.senders', { query: 'a', sort: 'name', ownAddresses: ['me@x'], limit: 50, offset: 0 }, 'mobile.people.senders', { query: 'a', sort: 'name', limit: 50, offset: 0 }, { items: [{ address: 'a@x' }], total: 1 }, { items: [{ address: 'a@x' }], total: 1 }],
  ['people.stats', { ids: ['p'], addresses: ['a@x'], ownAddresses: ['me@x'] }, 'mobile.people.stats', { ids: ['p'], addresses: ['a@x'] }, { p: { received: 1 } }, { p: { received: 1 } }],
  ['people.messages', { id: 'p', ownAddresses: ['me@x'], limit: 50, direction: 'sent', after: { sortMs: 1 } }, 'mobile.people.messages', { id: 'p', limit: 50, direction: 'sent', after: { sortMs: 1 } }, { items: [{ uid: 1 }], next: null }, { items: [{ uid: 1 }], next: null }],
  ['people.list', { query: '', sort: 'last', vipOnly: false, limit: 50, offset: 0 }, 'mobile.people.list', { vipOnly: false, sort: 'last', limit: 50, offset: 0 }, { people: [{ id: 'p' }], total: 1 }, { items: [{ id: 'p' }], total: 1, indexReady: true }],
  ['people.owners', { addresses: ['a@x'] }, 'mobile.people.owners', { addresses: ['a@x'] }, { 'a@x': { personId: 'p', favorite: false } }, { 'a@x': { personId: 'p', favorite: false } }],
  ['people.proposals', {}, 'mobile.people.proposals', {}, [{ a: 'p', b: 'q', reason: 'name' }], [{ a: 'p', b: 'q', reason: 'name' }]],
  ['people.review.list', { ownAddresses: ['me@x'], limit: 100 }, 'mobile.people.review.list', { limit: 100 }, [{ address: 'a@x' }], [{ address: 'a@x' }]],
  ['people.review.accept', { items: [{ address: 'a@x', name: 'A' }] }, 'mobile.people.review.accept', { items: [{ address: 'a@x', name: 'A' }] }, { ids: ['p'] }, { ids: ['p'] }],
  ['people.review.dismiss', { addresses: ['a@x'] }, 'mobile.people.review.dismiss', { addresses: ['a@x'] }, { ok: true }, { ok: true }],
  ['people.merge_preview', { ids: ['p', 'q'], keepId: 'p' }, 'mobile.people.mergePreview', { ids: ['p', 'q'], keepId: 'p' }, { id: 'p' }, { id: 'p' }],
  ['people.merge', { ids: ['p', 'q'], keepId: 'p' }, 'mobile.people.merge', { ids: ['p', 'q'], keepId: 'p' }, { id: 'p' }, { id: 'p' }],
  ['people.split', { id: 'p', recordIds: ['r'] }, 'mobile.people.split', { id: 'p', recordIds: ['r'] }, { newId: 'n' }, { newId: 'n' }],
  ['people.undo', {}, 'mobile.people.undo', {}, { op: 'merge', count: 1 }, { op: 'merge', count: 1 }],
  ['people.journal', { limit: 30 }, 'mobile.people.journal', { limit: 30 }, [{ op: 'merge' }], [{ op: 'merge' }]],
  ['people.import_vcf', { text: 'BEGIN:VCARD' }, 'mobile.people.importVcf', { text: 'BEGIN:VCARD' }, { created: 1, linked: 0, skipped: 0 }, { created: 1, linked: 0, skipped: 0 }],
  // Wave 3: thin engine handlers answering the daemon's shapes.
  ['body.scan', { html: '<p>x</p>', blocking: true, links: true, texts: { k: 'v' } }, 'mobile.body.scan', { html: '<p>x</p>', blocking: true, links: true, texts: { k: 'v' } }, { count: 0, html: null }, { count: 0, html: null }],
  ['body.classify_links', { links: [{ href: 'https://a.test', text: 'a' }], texts: {} }, 'mobile.body.classifyLinks', { links: [{ href: 'https://a.test', text: 'a' }], texts: {} }, [{ level: null }], [{ level: null }]],
  ['body.verdicts', { rows: [{ id: 'r', key: 'k' }], linkSafetyEnabled: true }, 'mobile.body.verdicts', { rows: [{ id: 'r', key: 'k' }], linkSafetyEnabled: true }, { rows: { r: { _senderAlert: 'red' } }, trackers: {} }, { rows: { r: { _senderAlert: 'red' } }, trackers: {} }],
  ['body.verdicts', { backfill: [{ key: 'k', accountId: 'a', mailbox: 'INBOX', uid: 7, messageId: '<m@x>' }], limit: 1 }, 'mobile.body.verdicts', { backfill: [{ key: 'k', accountId: 'a', mailbox: 'INBOX', uid: 7, messageId: '<m@x>' }], limit: 1 }, { rows: {}, trackers: { k: { count: 1, vendors: ['V'] } } }, { rows: {}, trackers: { k: { count: 1, vendors: ['V'] } } }],
  ['dkim_key', { domain: 'x.org', selector: 's1', accountEmail: 'me@x.org' }, 'mobile.dkimKey', { domain: 'x.org', selector: 's1', accountEmail: 'me@x.org' }, { key: { kind: 'rsa', bits: 2048 } }, { key: { kind: 'rsa', bits: 2048 } }],
  // Text in an attachment preview's picture (Apple Vision in the engine), and a message export's
  // remote images (the engine's guarded fetch, kept in its cache): the daemon's own shapes.
  ['ocr_recognize_lines', { image: 'QUJD', mime: 'image/png' }, 'mobile.ocrRecognizeLines', { image: 'QUJD', mime: 'image/png' }, { supported: true, reason: null, lines: [{ text: 'hi', x: 0.1, y: 0.2, w: 0.3, h: 0.1 }] }, { supported: true, reason: null, lines: [{ text: 'hi', x: 0.1, y: 0.2, w: 0.3, h: 0.1 }] }],
  ['fetch_remote_asset', { url: 'https://x.org/a.png', accountEmail: 'me@x.org' }, 'mobile.fetchRemoteAsset', { url: 'https://x.org/a.png', accountEmail: 'me@x.org' }, { mime: 'image/png', base64: 'QUJD', bytes: 3 }, { mime: 'image/png', base64: 'QUJD', bytes: 3 }],
  ['dns_mail_health', { domain: 'x.org', newImapHost: 'imap.y.org' }, 'mobile.dnsMailHealth', { domain: 'x.org', newImapHost: 'imap.y.org' }, { mx: ['mx.x.org'] }, { mx: ['mx.x.org'] }],
  ['resolve_email_settings', { domain: 'x.org' }, 'mobile.resolveEmailSettings', { domain: 'x.org' }, { imapHost: 'imap.x.org' }, { imapHost: 'imap.x.org' }],
  ['views.folders', { viewId: 'v', accounts: [{ accountId: 'a' }], unread: true }, 'mobile.views.folders', { viewId: 'v', unread: true }, { available: true, folders: [{ key: 'inbox' }] }, { available: true, folders: [{ key: 'inbox' }] }],
  ['views.senders', { def: { query: 'x' }, accounts: [{ accountId: 'a' }], limit: 20 }, 'mobile.views.senders', { def: { query: 'x' }, limit: 20 }, { available: true, senders: [{ address: 'x@y' }] }, { available: true, senders: [{ address: 'x@y' }] }],
  ['views.holding', { accounts: [{ accountId: 'a' }], accountId: 'a', mailbox: 'INBOX', uid: 7 }, 'mobile.views.holding', { accountId: 'a', folder: 'INBOX', uid: 7 }, { available: true, viewIds: ['v'], messageId: '<7>' }, { available: true, viewIds: ['v'], messageId: '<7>' }],
  ['views.picker_members', { accounts: [{ accountId: 'a' }] }, 'mobile.views.pickerMembers', {}, { available: true, members: { v: { a: { INBOX: [1] } } } }, { available: true, members: { v: { a: { INBOX: [1] } } } }],
  // `accounts` here are account ids the typeahead is narrowed to, not desktop account objects.
  ['search.suggest', { prefix: 'an', accounts: ['a'], mailboxes: ['INBOX'], limit: 10 }, 'mobile.search.suggest', { prefix: 'an', accounts: ['a'], mailboxes: ['INBOX'], limit: 10 }, [{ kind: 'term', term: 'and', count: 1 }], [{ kind: 'term', term: 'and', count: 1 }]],
  ['scheduled.suggest_tz', { address: 'a@x' }, 'mobile.scheduled.suggestTz', { address: 'a@x' }, { headerOffsetMinutes: -240, headerDateMs: 5, rememberedTz: null }, { headerOffsetMinutes: -240, headerDateMs: 5, rememberedTz: null }],
  ['snooze.list', {}, 'mobile.snooze.list', {}, [{ id: 'snz_1', state: 'snoozed' }], [{ id: 'snz_1', state: 'snoozed' }]],
  ['snooze.cancel', { id: 'snz_1' }, 'mobile.snooze.cancel', { id: 'snz_1' }, { id: 'snz_1', state: 'woken' }, { id: 'snz_1', state: 'woken' }],
  ['aliases.discover', { account: { id: 'a' }, accountId: 'a' }, 'mobile.aliases.discover', { accountId: 'a' }, { provider: { status: 'unsupported', aliases: [] }, detected: [] }, { provider: { status: 'unsupported', aliases: [] }, detected: [] }],
  ['aliases.dismiss', { accountId: 'a', loginEmail: 'me@x.org', address: 'b@x.org' }, 'mobile.aliases.dismiss', { accountId: 'a', address: 'b@x.org' }, { aliases: [], dismissed: ['b@x.org'] }, { aliases: [], dismissed: ['b@x.org'] }],
  ['aliases.refresh', { accountId: 'a', loginEmail: 'me@x.org' }, 'mobile.aliases.refresh', { accountId: 'a', loginEmail: 'me@x.org' }, { added: [], suggestions: [], providerStatus: 'unsupported', aliases: [], dismissed: [], displayName: null }, { added: [], suggestions: [], providerStatus: 'unsupported', aliases: [], dismissed: [], displayName: null }],
];

it.each(cases)('%s reaches the engine in its shape and answers in the desktop shape', async (method, params, engineMethod, engineParams, engineReply, desktopReply) => {
  rpc.mockResolvedValueOnce(engineReply);
  expect(await daemonCall(method, params)).toEqual(desktopReply);
  if (engineMethod) expect(rpc).toHaveBeenCalledWith(engineMethod, engineParams);
  else expect(rpc).not.toHaveBeenCalled();
});

it('imap_set_flags_batch splits at the engine\'s limit, and a flag it has no action for is refused', async () => {
  rpc.mockResolvedValue({ queued: 1, skipped: [] });
  const uids = Array.from({ length: 200 }, (_, i) => i + 1);
  const set = flags => daemonCall('imap_set_flags_batch', { account: { id: 'a' }, uids, mailbox: 'INBOX', flags, action: 'add' });
  expect((await set(['\\Seen'])).done).toEqual(uids);
  expect(rpc.mock.calls.map(([, p]) => p.uids.length)).toEqual([199, 1]);
  await expect(set(['\\Answered'])).rejects.toThrow('Unavailable on mobile');
  expect(rpc).toHaveBeenCalledTimes(2);
});

it('people.create sends the name and addresses, then the rest as an update, and answers the card', async () => {
  rpc.mockResolvedValueOnce({ id: 'p', person: { id: 'p' } }).mockResolvedValueOnce({ person: { id: 'p', org: 'X' } });
  const card = await daemonCall('people.create', { displayName: 'Ada', emails: ['a@x'], phones: [], org: 'X', notes: '' });
  expect(rpc).toHaveBeenNthCalledWith(1, 'mobile.people.create', { displayName: 'Ada', emails: ['a@x'] });
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.people.update', { id: 'p', patch: { phones: [], org: 'X', notes: '' } });
  expect(card).toEqual({ id: 'p', org: 'X' });
});

// Inline cid: images (attachmentUtils hydrateInlineImages): each asked index answers its part's
// bytes by Content-ID, from the engine's inline images, or null for one it cannot give now.
it('maildir_read_attachments answers the inline images the body references, by index', async () => {
  rpc.mockImplementation(async (method) => (method === 'mobile.message.body'
    ? { attachments: [{ section: '2', mime: 'image/png', contentId: '<p@x>' }, { section: '3', mime: 'image/png', contentId: '<q@x>' }] }
    : { images: { 'p@x': 'data:image/png;base64,UE5H' }, pending: {}, missing: [] }));
  const got = await daemonCall('maildir_read_attachments', { accountId: 'a', mailbox: 'Sent', uid: 85, attachmentIndices: [0, 1] });
  expect(got).toEqual(['UE5H', null]);
  expect(rpc).toHaveBeenCalledWith('mobile.message.inlineImages', { accountId: 'a', folder: 'Sent', uid: 85 });
});

// The desktop reader types a part by `contentType` (a data: URL of it); the engine names it `mime`.
it('a body\'s attachments carry the desktop\'s contentType', async () => {
  rpc.mockResolvedValueOnce({ html: '', attachments: [{ section: '2', mime: 'image/png', contentId: '<p@x>' }] });
  const { email } = await daemonCall('imap_get_email_light', { accountId: 'a', mailbox: 'INBOX', uid: 1 });
  expect(email.attachments[0].contentType).toBe('image/png');
});

it('follow_up.mark_announced asks nothing: the engine marks what it lists', async () => {
  await daemonCall('follow_up.mark_announced', { id: 'f' });
  expect(rpc).not.toHaveBeenCalled();
});

// Function entries: an answer composed of several engine calls, or none.
const rawAccount = { id: 'a', email: 'me@x', displayName: 'Me', imapHost: 'imap.x', imapPort: 993, security: 'ssl', smtpHost: 'smtp.x', smtpPort: 465, smtpSecurity: 'ssl' };
const deskAccount = { ...rawAccount, name: 'Me', credentialStored: true, imapSecurity: 'ssl', imap: { host: 'imap.x', port: 993, secure: true }, smtp: { host: 'smtp.x', port: 465, secure: true } };
const accountList = () => rpc.mockResolvedValueOnce({ accounts: [rawAccount] });
// The account's own settings: `sentFolder` is the desktop record's `sentFolderOverride`.
const accountSettings = (sentFolder = null) => rpc.mockResolvedValueOnce({ accountId: 'a', sentFolder, aliases: [] });

it('accounts.list and accounts.get answer the desktop account records with a version', async () => {
  accountList();
  accountSettings();
  expect(await daemonCall('accounts.list', {})).toEqual({ accounts: [deskAccount], version: 0 });
  expect(rpc).toHaveBeenCalledWith('mobile.accounts.list', {});
  accountList();
  accountSettings('Sent Items');
  expect(await daemonCall('accounts.get', { id: 'a' })).toEqual({ account: { ...deskAccount, sentFolderOverride: 'Sent Items' }, version: 0 });
  expect(rpc).toHaveBeenLastCalledWith('mobile.accountSettings.get', { accountId: 'a' });
  accountList();
  expect(await daemonCall('accounts.get', { id: 'z' })).toEqual({ account: null, version: 0 });
});

it('accounts.save patches the Sent folder through the account settings and answers it back', async () => {
  rpc.mockResolvedValueOnce({ accountId: 'a', sentFolder: 'Sent' });
  accountList();
  accountSettings('Sent');
  expect(await daemonCall('accounts.save', { patch: { id: 'a', fields: { sentFolderOverride: 'Sent' } } }))
    .toEqual({ accounts: [{ ...deskAccount, sentFolderOverride: 'Sent' }], accepted: ['a'], skipped: {}, version: 0, credentialVersion: 0, hostChanged: false });
  expect(rpc).toHaveBeenNthCalledWith(1, 'mobile.accountSettings.set', { accountId: 'a', values: { sentFolder: 'Sent' } });
});

it('accounts.save changes a password through the engine\'s account edit, which signs in first', async () => {
  accountList();
  rpc.mockResolvedValueOnce({ ok: true, account: rawAccount });
  accountSettings();
  expect(await daemonCall('accounts.save', { patch: { id: 'a', fields: { password: 'new' }, expected: { fields: {} } } }))
    .toEqual({ accounts: [deskAccount], accepted: ['a'], skipped: {}, version: 0, credentialVersion: 0, hostChanged: false });
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.accounts.update', { accountId: 'a', password: 'new', imapHost: 'imap.x', imapPort: 993, security: 'ssl', smtpHost: 'smtp.x', smtpPort: 465, smtpSecurity: 'ssl' });
  // A refused password is the server's answer, not a write failure.
  accountList();
  rpc.mockResolvedValueOnce({ ok: false, code: 'AUTH_FAILED', message: 'no' });
  await expect(daemonCall('accounts.save', { patch: { id: 'a', fields: { password: 'bad' } } })).rejects.toThrow('errors.conn.problem.serverRejectedEmailAddressPassword');
  // A server that did not answer is not a keychain that refused.
  accountList();
  rpc.mockResolvedValueOnce({ ok: false, code: 'CONNECT_FAILED', message: 'connection refused' });
  await expect(daemonCall('accounts.save', { patch: { id: 'a', fields: { password: 'new' } } })).rejects.toThrow('errors.conn.couldConnectMailServerCheck');
});

it('accounts.update sends the engine form and answers the desktop workflow reply', async () => {
  const fields = { imapHost: 'imap.y', imapPort: 993, imapSecurity: 'ssl', smtpHost: 'smtp.y', smtpPort: 587, password: 'pw' };
  accountList();
  rpc.mockResolvedValueOnce({ ok: true, account: { ...rawAccount, imapHost: 'imap.y' } });
  accountSettings();
  const reply = await daemonCall('accounts.update', { id: 'a', fields, expected: { fields: {} } });
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.accounts.update', { accountId: 'a', password: 'pw', imapHost: 'imap.y', imapPort: 993, security: 'ssl', smtpHost: 'smtp.y', smtpPort: 587, smtpSecurity: 'starttls' });
  // The workflow reply src/services/db/accounts.js accepts: versions included.
  expect(reply).toEqual({ ok: true, account: { ...deskAccount, imapHost: 'imap.y', imap: { ...deskAccount.imap, host: 'imap.y' } }, connectionCheck: null, hostChanged: true, version: 0, credentialVersion: 0 });
  accountList();
  rpc.mockResolvedValueOnce({ ok: false, code: 'AUTH_FAILED', message: 'no' });
  expect(await daemonCall('accounts.update', { id: 'a', fields, expected: {} }))
    .toEqual({ ok: false, stage: 'probe', error: 'errors.conn.couldReachMailServerCheck', errorCode: 'AUTH_FAILED', host: 'imap.y', port: 993 });
  // An SMTP refusal names the SMTP server, so changeServer prefixes it as SMTP's.
  accountList();
  rpc.mockResolvedValueOnce({ ok: false, code: 'SMTP_FAILED', message: 'no' });
  expect(await daemonCall('accounts.update', { id: 'a', fields: { ...fields, smtpPort: '587' }, expected: {} }))
    .toEqual({ ok: false, stage: 'probe', error: 'errors.conn.couldReachMailServerCheck', errorCode: 'SMTP_FAILED', host: 'smtp.y', port: 587 });
});

it('Change server starts from the account\'s own security, and keeps SMTP\'s on an unchanged port', async () => {
  const own = { ...rawAccount, security: 'starttls', smtpPort: 2465, smtpSecurity: 'ssl' };
  rpc.mockResolvedValueOnce({ accounts: [own] });
  accountSettings();
  expect((await daemonCall('accounts.list', {})).accounts[0].imapSecurity).toBe('starttls');
  rpc.mockResolvedValueOnce({ accounts: [own] });
  rpc.mockResolvedValueOnce({ ok: true, account: own });
  accountSettings();
  await daemonCall('accounts.update', { id: 'a', fields: { imapHost: 'imap.y', imapPort: 143, imapSecurity: 'starttls', smtpHost: 'smtp.y', smtpPort: 2465, password: 'pw' }, expected: {} });
  expect(rpc).toHaveBeenCalledWith('mobile.accounts.update', expect.objectContaining({ security: 'starttls', smtpSecurity: 'ssl' }));
});

it('accounts.update refuses what the engine cannot change: a JMAP session, or fields other than the servers', async () => {
  await expect(daemonCall('accounts.update', { id: 'a', fields: { jmapSessionUrl: 'https://j.x/session', imapHost: 'j.x', password: 'p', updatedAt: 'now' } })).rejects.toThrow(/Unavailable on mobile/);
  await expect(daemonCall('accounts.update', { id: 'a', fields: { displayName: 'New' } })).rejects.toThrow(/Unavailable on mobile/);
  expect(rpc).not.toHaveBeenCalled();
});

const settings = (aliases, dismissedAliases = []) => ({ accountId: 'a', aliases, dismissedAliases, sendAs: 'b@x.org' });
it('aliases.list/add/remove keep the account settings `aliases` and `dismissedAliases`', async () => {
  rpc.mockResolvedValueOnce(settings([{ address: 'b@x.org', name: '' }], ['z@x.org']));
  expect(await daemonCall('aliases.list', { accountId: 'a', loginEmail: 'me@x.org' })).toEqual({ aliases: [{ address: 'b@x.org', name: '' }], dismissed: ['z@x.org'] });
  expect(rpc).toHaveBeenCalledWith('mobile.accountSettings.get', { accountId: 'a' });

  for (const [address, reason] of [['nope', 'invalid'], ['ME@x.org', 'login'], ['B@x.org', 'duplicate']]) {
    rpc.mockResolvedValueOnce(settings([{ address: 'b@x.org', name: '' }]));
    expect(await daemonCall('aliases.add', { accountId: 'a', loginEmail: 'me@x.org', address, name: '', source: 'manual' })).toEqual({ ok: false, reason });
  }
  // Added by hand, an address leaves the dismissed list.
  rpc.mockReset();
  const two = [{ address: 'b@x.org', name: '' }, { address: 'c@x.org', name: 'C', source: 'detected' }];
  rpc.mockResolvedValueOnce(settings([{ address: 'b@x.org', name: '' }], ['c@x.org', 'z@x.org'])).mockResolvedValueOnce(settings(two, ['z@x.org']));
  expect(await daemonCall('aliases.add', { accountId: 'a', loginEmail: 'me@x.org', address: ' c@x.org ', name: ' C ', source: 'detected' }))
    .toEqual({ ok: true, alias: { address: 'c@x.org', name: 'C', source: 'detected' }, aliases: two, dismissed: ['z@x.org'] });
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.accountSettings.set', { accountId: 'a', values: { aliases: two, dismissedAliases: ['z@x.org'] } });

  // Removed for good: a lookup never brings it back.
  rpc.mockReset();
  rpc.mockResolvedValueOnce(settings([{ address: 'b@x.org', name: '' }])).mockResolvedValueOnce({ ...settings([], ['b@x.org']), sendAs: '' });
  expect(await daemonCall('aliases.remove', { accountId: 'a', loginEmail: 'me@x.org', address: 'B@x.org' })).toEqual({ aliases: [], dismissed: ['b@x.org'], defaultFromCleared: true });
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.accountSettings.set', { accountId: 'a', values: { aliases: [], dismissedAliases: ['b@x.org'], sendAs: null } });
});

it('aliases.refresh with auto schedules nothing: the phone looks an account up only when asked', async () => {
  expect(await daemonCall('aliases.refresh', { accountId: 'a', loginEmail: 'me@x.org', auto: true })).toEqual({ scheduled: false });
  expect(rpc).not.toHaveBeenCalled();
});

it('drafts.list answers no managed drafts: the phone keeps its drafts in preview/compose', async () => {
  expect(await daemonCall('drafts.list', { draftId: 'd' })).toEqual({ drafts: [], managed: [], missingBody: false });
  expect(rpc).not.toHaveBeenCalled();
});

// The Scheduled folder and its launch pass read a wall clock, a zone and an envelope.
const outboxRow = { id: 's', accountId: 'a', to: 'Ann <ann@x.test>', subject: 'Later', state: 'queued', lastError: null, scheduledMs: 1792800061234, notBeforeMs: 1792800061234 };
const here = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

it('scheduled.list answers rows the Scheduled folder can draw, and every message that did not go', async () => {
  const waiting = { ...outboxRow, id: 'w', scheduledMs: null, lastError: 'HOST_UNREACHABLE' };
  const failed = { ...outboxRow, id: 'f', scheduledMs: null, state: 'failed', lastError: 'SMTP_FAILED' };
  const fresh = { ...outboxRow, id: 'n', scheduledMs: null };
  rpc.mockResolvedValueOnce([outboxRow, waiting, failed, fresh]);
  const rows = await daemonCall('scheduled.list', {});
  expect(rows.map(r => [r.id, r.status])).toEqual([['s', 'queued'], ['w', 'queued'], ['f', 'failed']]);
  for (const r of rows) {
    expect(r.localTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(r.tz).toBe(here());
    expect(JSON.parse(r.envelope).to).toBe('Ann <ann@x.test>');
    // Equal, or the launch pass (recomputeFireAt) reschedules it every time.
    expect(zonedTimeToEpoch(r.localTime, r.tz)).toBe(r.fireAt);
  }
  expect(rows[2].lastError).toBe('Not sent');
});

it('scheduled.update answers the whole row, not only its new time', async () => {
  rpc.mockResolvedValueOnce({ id: 's', state: 'queued', scheduledMs: 1792900000000 })
    .mockResolvedValueOnce([{ ...outboxRow, scheduledMs: 1792900000000 }]);
  const row = await daemonCall('scheduled.update', { id: 's', localTime: 'x', tz: 'y', fireAt: 1792900000000 });
  expect(rpc).toHaveBeenNthCalledWith(1, 'mobile.outbox.reschedule', { id: 's', sendAtMs: 1792900000000 });
  expect(row).toMatchObject({ id: 's', accountId: 'a', status: 'queued', tz: here() });
  expect(row.localTime).toMatch(/T/);
});

it('scheduled.send_now retries the outbox row and answers it re-read', async () => {
  rpc.mockResolvedValueOnce([outboxRow]).mockResolvedValueOnce({ id: 's', state: 'queued' }).mockResolvedValueOnce([{ ...outboxRow, scheduledMs: null }]);
  expect(await daemonCall('scheduled.send_now', { id: 's' })).toMatchObject({ id: 's', scheduledMs: null, status: 'queued', localTime: expect.stringMatching(/T/) });
  expect(rpc).toHaveBeenCalledWith('mobile.outbox.retry', { id: 's' });
  expect(rpc).toHaveBeenLastCalledWith('mobile.outbox.list');
  // Sent before the re-read: the row as it was, sending, never null.
  rpc.mockResolvedValueOnce([outboxRow]).mockResolvedValueOnce({ id: 's', state: 'queued' }).mockResolvedValueOnce([]);
  expect(await daemonCall('scheduled.send_now', { id: 's' })).toMatchObject({ id: 's', status: 'sending', localTime: expect.stringMatching(/T/) });
});

it('folders.status refresh answers each folder\'s counts from the folder list', async () => {
  rpc.mockResolvedValueOnce({ folders: [{ path: 'INBOX', name: 'Inbox', unseen: 2, total: 9, depth: 0, noselect: false }] });
  expect(await daemonCall('folders.status', { op: 'refresh', accountId: 'a', activeMailbox: 'INBOX', mailboxes: [] }))
    .toEqual({ rows: [{ path: 'INBOX', messages: 9, unseen: 2, uidNext: null, uidValidity: null }] });
  expect(rpc).toHaveBeenCalledWith('mobile.folders.list', { accountId: 'a' });
});

it('counts.unread answers each account\'s Inbox unread as the sidebar rows', async () => {
  rpc.mockResolvedValueOnce({ folders: [{ path: 'INBOX', unseen: 3 }] }).mockResolvedValueOnce({ folders: [{ path: 'Inbox', unseen: 1 }] }).mockResolvedValueOnce({ folders: [] });
  const presentation = { accounts: [{ id: 'a', name: 'A', email: 'a@x' }, { id: 'b', name: '', email: 'b@x' }, { id: 'h', name: 'H' }], hiddenAccounts: { h: true }, displayNames: { a: 'Work' }, accountOrder: ['b', 'a'] };
  expect(await daemonCall('counts.unread', { op: 'rows', baseline: { z: 4 }, presentation }))
    .toEqual({ counts: { z: 4, a: 3, b: 1, h: 0 }, rows: [{ id: 'b', label: 'b@x', unread: 1 }, { id: 'a', label: 'Work', unread: 3 }], total: 4, wrote: true });
  expect(rpc).toHaveBeenNthCalledWith(1, 'mobile.folders.list', { accountId: 'a' });
});

it('counts.unread applies a shift to the baseline and counts due follow-ups, as the daemon does', async () => {
  const presentation = { accounts: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] };
  const row = (seen = false) => ({ uid: 1, flags: seen ? ['\\Seen'] : [] });
  const shift = await daemonCall('counts.unread', { op: 'shift', sign: -1, mode: 'unreadOnly', baseline: { a: 3, b: 0 }, presentation,
    entries: [{ accountId: 'a', mailbox: 'INBOX', row: row() }, { accountId: 'a', mailbox: 'INBOX', row: row(true) }, { accountId: 'a', mailbox: 'Archive', row: row() }, { accountId: 'b', mailbox: 'INBOX', row: row() }] });
  expect(shift).toEqual({ counts: { a: 2, b: 0 }, rows: [{ id: 'a', label: 'A', unread: 2 }, { id: 'b', label: 'B', unread: 0 }], total: 2, wrote: true });
  expect(rpc).not.toHaveBeenCalled();
  const due = (id, accountId, extra = {}) => ({ id, accountId, state: 'due', sentMailbox: 'Sent', sentUid: 4, seen: false, announced: false, ...extra });
  const followUps = await daemonCall('counts.unread', { op: 'followUps', baseline: { a: 1, b: 2 }, presentation,
    before: [due('f1', 'b')], after: [due('f1', 'b', { seen: true }), due('f2', 'a')] });
  expect(followUps.counts).toEqual({ a: 2, b: 1 });
  expect(rpc).not.toHaveBeenCalled();
  // A recount: the engine's Inbox unread, and each due follow-up of the account on top.
  rpc.mockResolvedValueOnce({ folders: [{ path: 'INBOX', unseen: 3 }] }).mockResolvedValueOnce({ folders: [{ path: 'INBOX', unseen: 0 }] });
  const recount = await daemonCall('counts.unread', { op: 'recountRows', accountId: 'a', baseline: {}, presentation, projection: { followUps: [due('f2', 'a'), due('f3', 'a', { state: 'waiting' })] } });
  expect(recount.counts).toEqual({ a: 4, b: 0 });
});

it('deleted.recover into the vault is the desktop\'s: the phone refuses it rather than recover to the server', async () => {
  await expect(daemonCall('deleted.recover', { ids: ['d'], target: 'local' })).rejects.toThrow(/Unavailable on mobile/);
  expect(rpc).not.toHaveBeenCalled();
});

it('deleted.list pages through the bin and answers one array', async () => {
  const d = (id, row) => ({ id, accountId: 'a', mailbox: 'INBOX', uid: 1, row, deletedAt: 5 });
  rpc.mockResolvedValueOnce({ rows: [d('1', { subject: 's', uidNextAtDelete: 9 })], next: { deletedAt: 5, id: '1' } })
    .mockResolvedValueOnce({ rows: [d('2', { subject: 't' })], next: null });
  expect(await daemonCall('deleted.list')).toEqual([d('1', { subject: 's' }), d('2', { subject: 't' })]);
  expect(rpc).toHaveBeenNthCalledWith(1, 'mobile.deleted.list', {});
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.deleted.list', { after: { deletedAt: 5, id: '1' } });
});

it('snooze.ensure_folder answers no folder, so snooze.create snoozes in place through the engine and answers its row', async () => {
  expect(await daemonCall('snooze.ensure_folder', { account: { id: 'a' } })).toBeNull();
  expect(rpc).not.toHaveBeenCalled();
  const row = { id: 'snz_1', accountId: 'a', fromMailbox: 'INBOX', snoozedMailbox: 'Snoozed', uidInSnoozed: null, messageId: '<m@x>', wakeAt: 99, createdAt: 5, state: 'snoozed', attempts: 0, retryAt: 0, lastError: '' };
  rpc.mockResolvedValueOnce({ snoozed: 1, skipped: 0, rows: [row] });
  expect(await daemonCall('snooze.create', { accountId: 'a', mailbox: 'INBOX', snoozedMailbox: '', uid: 7, messageId: '<m@x>', wakeAt: 99 })).toEqual(row);
  expect(rpc).toHaveBeenCalledWith('mobile.snooze.create', { accountId: 'a', folder: 'INBOX', uids: [7], wakeAt: 99 });
  rpc.mockResolvedValueOnce({ snoozed: 0, skipped: 1, rows: [] });
  await expect(daemonCall('snooze.create', { accountId: 'a', mailbox: 'INBOX', snoozedMailbox: '', uid: 7, messageId: '<m@x>', wakeAt: 99 })).rejects.toThrow();
});

// The engine still finds what waits for its Undo to end: told of it, it leaves it out of the total
// too, on whichever page it would have come.
it('views.evaluate names the messages waiting for their Undo', async () => {
  const ids = [rowId('a', 'INBOX', 7), rowId('a', 'INBOX', 9), rowId('b', 'Sent', 1), rowId('a', 'INBOX', -42)];
  ids.forEach(id => hidden.add(id));
  rpc.mockResolvedValueOnce({ available: true, rows: [{ accountId: 'a', folder: 'INBOX', uid: 3, dateMs: 1 }], total: 900, cursor: null });
  const reply = await daemonCall('views.evaluate', { viewId: 'v', accounts: [] });
  expect(rpc).toHaveBeenCalledWith('mobile.views.evaluate', { viewId: 'v', waiting: { a: { INBOX: [7, 9] }, b: { Sent: [1] } } });
  expect(reply.total).toBe(900);
  ids.forEach(id => hidden.delete(id));
});

it('views.evaluate brings the rest of the conversations of a saved view\'s rows', async () => {
  rpc.mockResolvedValueOnce({ available: true, rows: [{ accountId: 'a', folder: 'INBOX', uid: 3, dateMs: 1 }, { accountId: 'a', folder: 'Sent', uid: 3, dateMs: 1 }], total: 2, cursor: null });
  rpc.mockResolvedValueOnce({ rows: [{ accountId: 'a', folder: 'Sent', uid: 5, dateMs: 2, messageId: '<m@x>', references: ['<r@x>'] }, { accountId: 'a', folder: 'INBOX', uid: 7, dateMs: 2 }] });
  hidden.add(rowId('a', 'INBOX', 7));
  const reply = await daemonCall('views.evaluate', { viewId: 'v', accounts: [{ accountId: 'a', address: 'me@x' }] });
  hidden.delete(rowId('a', 'INBOX', 7));
  expect(rpc).toHaveBeenLastCalledWith('mobile.views.conversations', { messages: { a: { INBOX: [3], Sent: [3] } } });
  expect(reply.threadRows).toEqual([expect.objectContaining({ _accountId: 'a', _accountEmail: 'me@x', _mailbox: 'Sent', uid: 5, references: ['<r@x>'] })]);
});

it('views.evaluate passes a sidebar folder\'s targets on to narrow the view', async () => {
  rpc.mockResolvedValueOnce({ available: true, rows: [], total: 0, cursor: null });
  await daemonCall('views.evaluate', { viewId: 'v', accounts: [{ accountId: 'a', address: 'me@x' }], folder: { a: 'Trash' } });
  expect(rpc).toHaveBeenCalledWith('mobile.views.evaluate', { viewId: 'v', folder: { a: 'Trash' } });
  // The Unread filter: the engine runs the view narrowed to unread.
  rpc.mockResolvedValueOnce({ available: true, rows: [], total: 0, cursor: null });
  await daemonCall('views.evaluate', { viewId: 'v', accounts: [], onlyUnread: true });
  expect(rpc).toHaveBeenCalledWith('mobile.views.evaluate', { viewId: 'v', onlyUnread: true });
});

it('ai.generate carries the desktop UI\'s recorded review to the engine', async () => {
  aiSettings.endpointConsented = true;
  rpc.mockResolvedValueOnce({ ok: true, text: 'Hi' });
  await daemonCall('ai.generate', { provider: { type: 'endpoint' }, prompt: 'p', accountIds: ['a'] });
  expect(rpc).toHaveBeenCalledWith('mobile.ai.generate', { prompt: 'p', accountIds: ['a'], confirmed: true });
});

it('ai.generate answers the text, and a refusal rejects with its code', async () => {
  const provider = { type: 'endpoint', url: 'https://ai.x' };
  rpc.mockResolvedValueOnce({ ok: true, text: 'Hi' });
  expect(await daemonCall('ai.generate', { provider, prompt: 'p', system: 's', maxTokens: 9, accountIds: ['a'] })).toEqual({ text: 'Hi' });
  expect(rpc).toHaveBeenCalledWith('mobile.ai.generate', { prompt: 'p', system: 's', maxTokens: 9, accountIds: ['a'] });
  rpc.mockResolvedValueOnce({ ok: false, code: 'REVIEW_REQUIRED' });
  await expect(daemonCall('ai.generate', { provider, prompt: 'p', noMailContent: true })).rejects.toMatchObject({ message: 'REVIEW_REQUIRED' });
  expect(rpc).toHaveBeenLastCalledWith('mobile.ai.generate', { prompt: 'p', noMailContent: true });
});

it('insights.build finishes at once (the engine builds per query); status, release answer ready', async () => {
  expect(await daemonCall('insights.build', { buildId: 'b', accountIds: ['a'], accounts: [], ownAddressesByAccount: {} })).toEqual({ ok: true, buildId: 'b' });
  expect(emit).toHaveBeenCalledWith('insights-build-progress', expect.objectContaining({ buildId: 'b', finished: true, ok: true, loaded: 0, coverage: expect.objectContaining({ status: 'ready' }) }));
  expect(await daemonCall('insights.status', { buildId: 'b' })).toMatchObject({ ok: true, state: 'ready', loaded: 0, coverage: { status: 'ready' } });
  expect(await daemonCall('insights.release', { buildId: 'b' })).toEqual({ ok: true });
  expect(rpc).not.toHaveBeenCalled();
});

it('ai.providers answers the endpoint status the way desktop does, from the URL it is given', async () => {
  expect(await daemonCall('ai.providers', { endpointUrl: 'https://ai.x' })).toEqual([{ provider: 'endpoint', available: true, reason: '' }]);
  expect(await daemonCall('ai.providers', {})).toEqual([{ provider: 'endpoint', available: false, reason: 'not configured' }]);
  expect(rpc).not.toHaveBeenCalled();
});

it('ai.providers with a probe asks the engine to try the address', async () => {
  rpc.mockResolvedValueOnce({ provider: 'endpoint', available: false, reason: 'E_AI_ENDPOINT_UNREACHABLE' });
  expect(await daemonCall('ai.providers', { endpointUrl: 'https://ai.x', probe: true })).toEqual([{ provider: 'endpoint', available: false, reason: 'E_AI_ENDPOINT_UNREACHABLE' }]);
  expect(rpc).toHaveBeenCalledWith('mobile.ai.probe', { url: 'https://ai.x' });
});

it('net.probe answers the webview\'s online state', async () => {
  expect(await daemonCall('net.probe')).toEqual({ online: navigator.onLine });
});

it('unsubscribe.senders and .history answer one account\'s rows from the engine list', async () => {
  const list = { senders: [{ accountId: 'a', address: 'n@x', name: 'N', folder: 'INBOX', lastMs: 0, count: 2, method: 'browser' }, { accountId: 'b', address: 'o@x' }],
    history: [{ address: 'n@x', accountId: 'a', unsubscribedAt: 5, method: 'browser', status: 'opened' }, { accountId: 'b' }] };
  rpc.mockResolvedValueOnce(list).mockResolvedValueOnce(list);
  expect(await daemonCall('unsubscribe.senders', { accountId: 'a' }))
    .toEqual([{ accountId: 'a', address: 'n@x', name: 'N', mailbox: 'INBOX', lastAt: new Date(0).toISOString(), count: 2, method: 'browser' }]);
  expect(await daemonCall('unsubscribe.history', { accountId: 'a' })).toEqual([list.history[0]]);
  // A sender the engine has no date for answers no date, not a throw.
  rpc.mockResolvedValueOnce({ senders: [{ accountId: 'a', address: 'n@x', folder: 'INBOX', lastMs: null }], history: [] });
  expect((await daemonCall('unsubscribe.senders', { accountId: 'a' }))[0].lastAt).toBeNull();
  expect(rpc).toHaveBeenCalledWith('mobile.unsubscribe.list', {});
});

// "More fonts" said a font downloads and nothing came: no phone path, and no frame of its progress.
it('downloads a Google font in the engine and passes its frames on as the daemon sends them', async () => {
  rpc.mockResolvedValue({ family: 'Lato', state: 'downloading' });
  expect(await daemonCall('fonts.download', { family: 'Lato' })).toEqual({ family: 'Lato', state: 'downloading' });
  await daemonCall('fonts.download', { family: 'Lato', origin: 'settings' });
  expect(rpc).toHaveBeenLastCalledWith('mobile.fonts.download', { family: 'Lato', origin: 'settings' });
  await daemonCall('fonts.download', { family: 'Lato', preview: true, origin: 'settings' });
  expect(rpc).toHaveBeenLastCalledWith('mobile.fonts.download', { family: 'Lato', preview: true, origin: 'settings' });
  // Who asked is the caller's to say: the engine refuses a call that does not (a mail being opened).
  await daemonCall('fonts.download', { family: 'Lato' });
  expect(rpc).toHaveBeenLastCalledWith('mobile.fonts.download', { family: 'Lato' });
  const heard = listen.mock.calls.filter(([name]) => name === 'mobile.fonts.download');
  expect(heard).toHaveLength(1);
  heard[0][1]({ family: 'Lato', state: 'ready' });
  expect(emit).toHaveBeenCalledWith('font-download', { family: 'Lato', state: 'ready' });
  for (const method of ['fonts.list', 'fonts.read', 'fonts.remove']) expect(phonePath(method)).toBe('phone');
  // The names of the fonts installed on a computer: that button is not on the phone.
  expect(phonePath('fonts.installed')).toBe('desktopOnly');
});

it('bimi_logo and gravatar find the account by its address', async () => {
  accountList();
  rpc.mockResolvedValueOnce({ logo: 'data:image/svg+xml;base64,x' });
  expect(await daemonCall('bimi_logo', { domain: 'x.org', authenticationResults: 'dmarc=pass', accountEmail: 'ME@x' })).toEqual({ logo: 'data:image/svg+xml;base64,x' });
  expect(rpc).toHaveBeenNthCalledWith(2, 'mobile.bimi.logo', { accountId: 'a', domain: 'x.org', authenticationResults: 'dmarc=pass' });
  accountList();
  rpc.mockResolvedValueOnce({ image: 'data:image/png;base64,y' });
  expect(await daemonCall('gravatar', { email: 'me@x', accountEmail: 'me@x' })).toEqual({ image: 'data:image/png;base64,y' });
  expect(rpc).toHaveBeenNthCalledWith(4, 'mobile.gravatar.get', { accountId: 'a' });
  accountList();
  expect(await daemonCall('gravatar', { email: 'other@x', accountEmail: 'other@x' })).toEqual({ image: null });
});

it('the desktop-only names never reach the bridge on the phone', () => {
  // mail_search_*: preview/workspace.js replaces performSearch. accounts.switch_transport: the
  // desktop UI invokes the shell command `accounts_switch_transport`, never the daemon method.
  for (const m of ['mail_search_start', 'mail_search_cancel', 'accounts.switch_transport']) expect(phonePath(m)).toBe('desktopOnly');
});

// Settings > Accounts > Connection > "Auto-detect or create" the Sent folder.
it('finds the Sent folder, or creates it, under INBOX where the server takes no folder beside it', async () => {
  const ensure = () => daemonCall('imap_ensure_sent_mailbox', { account: { id: 'a' } });
  rpc.mockResolvedValueOnce({ folders: [{ path: 'INBOX' }, { path: 'Gesendet', specialUse: '\\Sent' }] });
  expect(await ensure()).toBe('Gesendet');
  rpc.mockResolvedValueOnce({ folders: [{ path: 'INBOX' }] }).mockResolvedValueOnce({ path: 'Sent' });
  expect(await ensure()).toBe('Sent');
  expect(rpc).toHaveBeenLastCalledWith('mobile.folders.create', { accountId: 'a', name: 'Sent' });
  rpc.mockResolvedValueOnce({ folders: [{ path: 'INBOX' }] }).mockRejectedValueOnce(new Error('refused')).mockResolvedValueOnce({ path: 'INBOX.Sent' });
  expect(await ensure()).toBe('INBOX.Sent');
  expect(rpc).toHaveBeenLastCalledWith('mobile.folders.create', { accountId: 'a', name: 'Sent', parent: 'INBOX' });
});

// The Sent folder picker, Move folder and Notes ask for another account's saved folder list: the
// engine is the phone's saved copy. Unanswered, each showed no folders.
it('answers a saved folder list from the engine', async () => {
  const { getCachedMailboxes, saveMailboxes } = await import('../../services/db/caches');
  rpc.mockResolvedValueOnce({ folders: [{ path: 'INBOX', name: 'Inbox' }] });
  expect(await getCachedMailboxes('b')).toEqual([{ path: 'INBOX', name: 'Inbox' }]);
  expect(rpc).toHaveBeenLastCalledWith('mobile.folders.list', { accountId: 'b' });
  const calls = rpc.mock.calls.length;
  await saveMailboxes('b', [{ path: 'INBOX' }]);
  expect(rpc.mock.calls.length).toBe(calls);
});

// With no AI endpoint the engine checks nothing: the page said "No matches in the last 200 messages".
it('tells the Auto Tags page why a rule was not checked', async () => {
  for (const method of ['auto_tags.preview', 'auto_tags.backfill']) {
    rpc.mockResolvedValueOnce({ ok: false, code: 'AI_NOT_CONFIGURED' });
    await expect(daemonCall(method, { ruleId: 'r', accountId: 'a' })).rejects.toThrow('AI_NOT_CONFIGURED');
  }
});

it('ai.generate never sends an on-device request to the endpoint', async () => {
  rpc.mockClear();
  for (const type of ['localGguf', 'appleFm'])
    await expect(daemonCall('ai.generate', { provider: { type }, prompt: 'p', accountIds: ['a'] })).rejects.toThrow('E_NO_ON_DEVICE_MODEL');
  expect(rpc).not.toHaveBeenCalled();
});

it('a settings code the engine refuses fails with core\'s own code', async () => {
  rpc.mockResolvedValue({ ok: false, code: 'E_TRANSFER_DECRYPT' });
  await expect(daemonCall('transfer.settings_open', { password: 'p', frames: ['f'] })).rejects.toThrow('E_TRANSFER_DECRYPT');
});

it('views.hidden_members hands on the picks of single accounts and folders', async () => {
  rpc.mockResolvedValue({ available: true, members: {} });
  const picks = { viewIds: ['v'], viewIdsByAccount: { a: [] }, viewIdsByMailbox: { a: { Work: ['v'] } } };
  await daemonCall('views.hidden_members', { accounts: [{ accountId: 'a' }], ...picks });
  expect(rpc).toHaveBeenCalledWith('mobile.views.setHidden', picks);
});
