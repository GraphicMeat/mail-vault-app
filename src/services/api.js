import { bindNativeBatch } from './headerIdentity.js';
// API module — routes IMAP/SMTP/OAuth2 calls through the daemon transport layer.
// In dev mode (no __TAURI__), falls back to the sidecar HTTP server.
// In Tauri mode, transport.send() tries daemon socket first, then Tauri invoke().

import { send as transportSend } from './transport.js';
import { t } from '../i18n/index.js';

const IS_TAURI = typeof window !== 'undefined' && !!window.__TAURI__;

console.log('[api.js] Running in Tauri:', IS_TAURI);

// ── Transport-aware invoke ──────────────────────────────────────────────────

async function tauriInvoke(command, args = {}) {
  try {
    return await transportSend(command, args);
  } catch (error) {
    throw new ApiError(
      typeof error === 'string' ? error : error.message || 'Unknown error',
      0
    );
  }
}

// ── Dev mode HTTP fallback ──────────────────────────────────────────────────

const API_BASE = '/api';
const DEFAULT_FETCH_TIMEOUT = 30000;

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
  }
}

async function httpRequest(endpoint, options = {}) {
  const url = `${API_BASE}${endpoint}`;
  const timeout = options.timeout || DEFAULT_FETCH_TIMEOUT;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  let response;
  try {
    const { timeout: _timeout, ...fetchOptions } = options;
    response = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...fetchOptions.headers },
      ...fetchOptions,
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      throw new ApiError(`Request timed out (${endpoint}).`, 0);
    }
    throw new ApiError(`Server unreachable (${endpoint}): ${error.message}`, 0);
  }
  clearTimeout(timeoutId);

  let data;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(`Invalid response from server (${endpoint}): HTTP ${response.status}`, response.status);
  }

  if (!response.ok || !data.success) {
    throw new ApiError(data.error || `Request failed (${endpoint}): HTTP ${response.status}`, response.status);
  }

  return data;
}

// ── Exported API functions ──────────────────────────────────────────────────

export { ApiError };

// The daemon answers a failed connection test with `success:false` and an
// `errorCode` (plus the host and port it tried) rather than an RPC error, so
// the code can reach the app. Every caller expects a rejection, so it is
// turned back into one here, carrying the code along for
// describeConnectionError.
function rejectFailedTest(result) {
  if (result?.success !== false) return result;
  throw Object.assign(new ApiError(result.error || t('errors.conn.couldReachMailServerCheck'), 0), {
    errorCode: result.errorCode ?? null,
    host: result.host ?? null,
    port: result.port ?? null,
  });
}

export async function testConnection(account) {
  console.log('[api.js] testConnection: %s @ %s:%d', account.email, account.imapHost, account.imapPort);
  if (IS_TAURI) {
    return rejectFailedTest(await tauriInvoke('imap_test_connection', { account }));
  }
  return httpRequest('/test-connection', {
    method: 'POST',
    body: JSON.stringify({ account }),
    timeout: 45000,
  });
}

export async function smtpTestConnection(account) {
  return rejectFailedTest(await tauriInvoke('smtp_test_connection', { account }));
}

export async function fetchMailboxes(account) {
  if (IS_TAURI) {
    const data = await tauriInvoke('imap_get_mailboxes', { account });
    return data.mailboxes;
  }
  const data = await httpRequest('/mailboxes', {
    method: 'POST',
    body: JSON.stringify({ account }),
  });
  return data.mailboxes;
}

/**
 * The account's folder list, decided and fetched by the daemon: its stored copy
 * when that is fresh and complete (and `force` is not set), otherwise the
 * server's list, which it also stores. Not for a Graph account (the app lists
 * those itself). Resolves to
 * `{ mailboxes, fetchedAt, source: 'cache' | 'server', suspectEmpty? }`;
 * `suspectEmpty` means the server sent no folders over a real list and nothing
 * was stored.
 */
export async function loadMailboxes(account, { force = false } = {}) {
  // The dev-mode sidecar has no daemon to keep a stored copy: it lists, as it always did.
  if (!IS_TAURI) {
    return { mailboxes: await fetchMailboxes(account), fetchedAt: Date.now(), source: 'server', suspectEmpty: false };
  }
  return tauriInvoke('mailboxes.load', { accountId: account.id, account, force });
}

export async function fetchEmails(account, mailbox = 'INBOX', page = 1, limit = 200) {
  if (IS_TAURI) {
    return bindNativeBatch(await tauriInvoke('imap_get_emails', { account, mailbox, page, limit }), account.id, mailbox);
  }
  return httpRequest('/emails', {
    method: 'POST',
    body: JSON.stringify({ account, mailbox, page, limit }),
  });
}

// ── Delta-sync helpers ────────────────────────────────────────────────────

export async function checkMailboxStatus(account, mailbox = 'INBOX') {
  if (IS_TAURI) {
    // Returns { exists, uidValidity, uidNext, highestModseq }
    return tauriInvoke('imap_check_mailbox_status', { account, mailbox });
  }
  return httpRequest('/mailbox-status', {
    method: 'POST',
    body: JSON.stringify({ account, mailbox }),
  });
}

export async function fetchFolderStatus(account, mailboxes) {
  if (IS_TAURI) {
    // [{ path, messages, unseen, uidNext, uidValidity }] — a folder the
    // server refused STATUS for is absent.
    return tauriInvoke('imap_folder_status', { account, mailboxes });
  }
  // No HTTP endpoint exists for STATUS — [] means "no counts", not an error.
  return [];
}

export async function fetchChangedFlags(account, mailbox = 'INBOX', sinceModseq) {
  if (IS_TAURI) {
    const data = await tauriInvoke('imap_fetch_changed_flags', { account, mailbox, sinceModseq });
    return data.changes; // [{ uid, flags }]
  }
  const data = await httpRequest('/fetch-changed-flags', {
    method: 'POST',
    body: JSON.stringify({ account, mailbox, sinceModseq }),
  });
  return data.changes;
}

export async function searchAllUids(account, mailbox = 'INBOX') {
  if (IS_TAURI) {
    const data = await tauriInvoke('imap_search_all_uids', { account, mailbox });
    return data.uids;
  }
  const data = await httpRequest('/search-all-uids', {
    method: 'POST',
    body: JSON.stringify({ account, mailbox }),
  });
  return data.uids;
}

export async function fetchHeadersByUids(account, mailbox = 'INBOX', uids = []) {
  if (IS_TAURI) {
    return bindNativeBatch(await tauriInvoke('imap_fetch_headers_by_uids', { account, mailbox, uids }), account.id, mailbox);
  }
  return httpRequest('/fetch-headers-by-uids', {
    method: 'POST',
    body: JSON.stringify({ account, mailbox, uids }),
  });
}

/**
 * The full-fetch RPC reports proven absence as an error string with this
 * prefix, where `imap_get_email_light` reports it as `gone: true` (see
 * handlers/imap.rs). The prefix stays the wire format — `errors.E_UID_GONE` is
 * a live catalog key in every locale, and src-tauri/src-daemon tests pin it —
 * so the shapes are reconciled here instead: one fact, one JS type.
 */
const UID_GONE_PREFIX = 'E_UID_GONE:';

export async function fetchEmail(account, uid, mailbox = 'INBOX') {
  try {
    if (IS_TAURI) {
      const data = await tauriInvoke('imap_get_email', { account, uid, mailbox });
      return data.email;
    }
    const data = await httpRequest(`/email/${uid}`, {
      method: 'POST',
      body: JSON.stringify({ account, mailbox }),
    });
    return data.email;
  } catch (error) {
    // Rejections reach here as an ApiError, a bare string, or something else
    // entirely — read the message defensively rather than assuming a shape.
    const message = typeof error === 'string' ? error : error?.message;
    if (typeof message === 'string' && message.startsWith(UID_GONE_PREFIX)) {
      throw new MessageGoneError(uid, mailbox);
    }
    throw error;
  }
}

/**
 * The server proved this uid is not in the mailbox — a tagged OK with no rows,
 * twice (see `uid_still_present` in src-core/src/imap/mod.rs). Distinct from
 * every other body-fetch failure, which proves only that the fetch failed.
 *
 * Thrown rather than returned so the existing callers keep the contract they
 * already have; `selectEmail` and `saveEmailLocally` read the flag, to prune
 * the row instead of reporting a failure that has nothing to retry.
 */
export class MessageGoneError extends Error {
  constructor(uid, mailbox) {
    super(`Message UID ${uid} is no longer in ${mailbox}`);
    this.name = 'MessageGoneError';
    this.messageGone = true;
    this.uid = uid;
    this.mailbox = mailbox;
  }
}

/**
 * The daemon refused a download-ahead fetch because the account's daily
 * download limit is spent (`imap_get_email_light`, `{success: false,
 * limitReached: true, limitBytes, resumeAfterMs}`). Not a failure of the
 * message: retrying today only asks the same question, so the pipeline pauses
 * until `resumeAfterMs` (the next UTC midnight, epoch ms) instead.
 */
export class LimitReachedError extends Error {
  constructor({ limitBytes, resumeAfterMs, uid, mailbox } = {}) {
    super('Daily download limit reached');
    this.name = 'LimitReachedError';
    this.limitReached = true;
    this.limitBytes = limitBytes ?? null;
    this.resumeAfterMs = resumeAfterMs ?? null;
    this.uid = uid;
    this.mailbox = mailbox;
  }
}

/** OpenPGP secret keys (`src-daemon/src/handlers/pgp.rs`). Each answers `{ keys: [{ fingerprint, userIds, created }] }`. */
export async function pgpListKeys() {
  return transportSend('pgp.list_keys', {});
}

/** `armored` is the key's text, read by the app: the daemon never opens a user-picked file. */
export async function pgpImportKey(armored, passphrase = '') {
  return transportSend('pgp.import_key', { armored, passphrase });
}

export async function pgpRemoveKey(fingerprint) {
  return transportSend('pgp.remove_key', { fingerprint });
}

// `intent` tells the daemon why the body is fetched, which decides whether it
// is kept on disk under the account's download mode: 'open' (default; a
// message the user opened, kept in every mode but On Demand), 'backfill' (the
// download-ahead pipeline, kept only inside the window) or 'export' (as open).
export async function fetchEmailLight(account, uid, mailbox = 'INBOX', accountId = null, { background = false, intent } = {}) {
  if (IS_TAURI) {
    const params = { account, uid, mailbox, background };
    if (accountId) params.accountId = accountId;
    if (intent) params.intent = intent;
    const data = await tauriInvoke('imap_get_email_light', params);
    if (data?.gone) throw new MessageGoneError(data.uid ?? uid, data.mailbox ?? mailbox);
    // Only a download-ahead fetch (`intent: 'backfill'`) is ever answered this
    // way: the account's daily download limit is spent for the UTC day.
    if (data?.limitReached) throw new LimitReachedError({ limitBytes: data.limitBytes, resumeAfterMs: data.resumeAfterMs, uid: data.uid ?? uid, mailbox: data.mailbox ?? mailbox });
    // The daemon auto-caches the body it just fetched; `cached` says the vault
    // holds the file now, so the caller can mark it saved with no vault read.
    if (data.email && data.cached === true) data.email.vaultCached = true;
    return data.email;
  }
  // Dev mode fallback — fetch full email, strip heavy fields client-side
  const data = await httpRequest(`/email/${uid}`, {
    method: 'POST',
    body: JSON.stringify({ account, mailbox }),
  });
  const email = data.email;
  if (email) {
    delete email.rawSource;
    if (email.attachments) {
      email.attachments = email.attachments.map(({ content, ...meta }) => meta);
    }
  }
  return email;
}

/**
 * Write every real attachment of a mailbox's cached .eml files to the
 * attachment cache, newest first, on a Rust thread. Fire-and-forget: the
 * pipeline calls it after the body pass and nothing waits on it.
 */
export function prefetchAttachments(accountId, mailbox) {
  if (!IS_TAURI) return Promise.resolve(0);
  return tauriInvoke('prefetch_attachments', { accountId, mailbox });
}

export async function updateEmailFlags(account, uid, flags, action = 'add', mailbox = 'INBOX') {
  if (IS_TAURI) {
    return tauriInvoke('imap_set_flags', { account, uid, mailbox, flags, action });
  }
  return httpRequest(`/email/${uid}/flags`, {
    method: 'POST',
    body: JSON.stringify({ account, mailbox, flags, action }),
  });
}

/**
 * One flag change for many uids of one folder: one SELECT and one
 * `UID STORE` on the daemon's side. Resolves to
 * `{ success, written, done: [uid], skipped: [uid] }`; `skipped` are
 * import-range uids, never sent to the server.
 */
export async function updateEmailFlagsBatch(account, uids, flags, action = 'add', mailbox = 'INBOX') {
  return tauriInvoke('imap_set_flags_batch', { account, mailbox, uids, flags, action });
}

// ── the daemon's delete queue (src-daemon/src/delete_queue.rs) ──
//
// The daemon journals a delete before it sends it, retries it on its own
// schedule and keeps replaying it in the background until it lands, with or
// without a window open. The app only submits, lists and cancels.

/**
 * One (account, folder) delete. Resolves to `{ landed, queued, dropped }`:
 * `landed` `[{kind: 'deleted', uid, trash, trashUid, binId} | {kind: 'gone', uid}]`,
 * `queued` uids still owed (settled later by `delete-queue-landed`), and
 * `dropped` `[{uid, reason}]` refused for good. Can take minutes; no budget.
 *
 * The app says what it wants; the daemon decides what that means for the
 * folder (src-daemon/src/message_delete.rs). `mode`:
 *   'auto'      (default) the delete rule both apps share
 *               (src-core/src/actions/policy.rs): outside Trash a move to
 *               Trash, inside Trash deleted for good. An account with no
 *               Trash moves INBOX and deletes any other folder for good. The
 *               daemon finds Trash on the server; nothing here does.
 *   'trash'     always a move to the account's Trash.
 *   'permanent' always removed for good.
 * `bin: false` skips the daemon's copy into the deleted-mail bin (a cleanup
 * rule over mail the vault already holds).
 */
// `shownUidValidity`: the folder generation the rows were read in, when the
// app knows one. The daemon refuses the delete if its cache already holds
// another; it never lets a delete through on it.
export function deleteQueueSubmit({ accountId, mailbox, uids }, { mode = 'auto', bin = true, arg = {}, shownUidValidity } = {}) {
  return transportSend('delete_queue.submit', { accountId, mailbox, uids, mode, bin, arg, ...(shownUidValidity ? { shownUidValidity } : {}) });
}

/**
 * The undo of a delete, in the daemon: each item back out of Trash (by its
 * Trash uid, else its Message-ID), else from the deleted-mail bin, one MOVE
 * per (account, Trash, folder). The daemon re-keys the header cache and the
 * vault and drops the bin copy; the reply says which old uid became which.
 * `items`: `{ accountId, mailbox, uid, trash, trashUid, messageId, binId, row? }`.
 * Answers `{ restored: [{ accountId, mailbox, uid, newUid }], failed: [{ accountId, mailbox, uid, error }] }`.
 */
export function restoreMessages(items) {
  return transportSend('messages.restore', { items });
}

/** The delete entries still owed, with `attempts` and `failures` by uid. */
export async function deleteQueueList() {
  const list = await transportSend('delete_queue.list', {});
  return Array.isArray(list) ? list : [];
}

/** Give up on `uids` of delete entry `id`. */
export function deleteQueueCancel(id, uids) {
  return transportSend('delete_queue.cancel', { id, uids });
}

/** One replay pass now. Answers its counts once the pass is over. */
export function deleteQueueRun({ reason = 'manual' } = {}) {
  return transportSend('delete_queue.run', { reason });
}

// A send RPC (`compose.send`, `smtp_send_email`). Two answers mean the
// message may have gone out, and both throw with `mayHaveSent: true` so no
// caller reads them as sent or as safely unsent: the daemon's own
// `{ success: false, mayHaveSent: true, error }` (cut off after DATA), and a
// lost daemon (`DAEMON_UNAVAILABLE`: crashed, quit or updated after the
// request may have reached it, so the server may have the bytes). The second
// is conservative: a daemon that was never reached reads the same, and the
// user's Retry is still there. An outdated daemon ran nothing and stays a
// plain error.
async function invokeSend(command, args) {
  let result;
  try {
    result = await transportSend(command, args);
  } catch (error) {
    const message = typeof error === 'string' ? error : error?.message || 'Unknown error';
    const failed = new ApiError(message, 0);
    if (error?.code === 'DAEMON_UNAVAILABLE') failed.mayHaveSent = true;
    throw failed;
  }
  if (result?.mayHaveSent === true) {
    throw Object.assign(new Error(result.error || 'The message may have gone out'), { mayHaveSent: true });
  }
  return result;
}

export async function sendEmail(account, email, sentMailbox = null) {
  if (IS_TAURI) {
    return invokeSend('smtp_send_email', { account, email, sentMailbox });
  }
  return httpRequest('/send', {
    method: 'POST',
    body: JSON.stringify({ account, email }),
  });
}

// Resolve or CREATE the Sent mailbox on the IMAP server. Tier 3 fallback for
// servers that don't advertise SPECIAL-USE and whose Sent folder name isn't
// matched by the frontend heuristic. Returns the resolved mailbox path.
export async function ensureSentMailbox(account) {
  if (IS_TAURI) {
    return tauriInvoke('imap_ensure_sent_mailbox', { account });
  }
  throw new Error('ensureSentMailbox: not supported outside Tauri');
}

// Compose's send, in the daemon (src-daemon/src/handlers/compose.rs).
// `compose.stage` builds the MIME and writes the local copy into `mailbox`
// before anything is sent, so the email is never lost even if the send or the
// server's Sent APPEND fails. Answers { uid, mailbox, messageId, entry }.
// Refuses with `E_COMPOSE_BUILD:` or `E_COMPOSE_STAGE:`.
export async function stageOutgoing(account, email, { accountId, mailbox, snippet, hasAttachments }) {
  if (IS_TAURI) {
    return tauriInvoke('compose.stage', { accountId, account, email, mailbox, snippet, hasAttachments });
  }
  throw new Error('stageOutgoing: not supported outside Tauri');
}

// `compose.send` sends the staged message under its Message-ID; past that
// point it never fails. Answers { success, mayHaveSent, messageId, entry }
// (the sent row). A send cut off after the server may have taken it answers
// { success: false, mayHaveSent: true, error }: thrown here with
// `mayHaveSent` (as is a daemon lost mid-call, `invokeSend`), so the outbox
// shows it as uncertain and never resends it on its own.
export async function sendStaged(account, email, {
  accountId, mailbox, uid, messageId, sentMailbox, snippet, hasAttachments, remindDays, ownAddresses, cancelScheduledId,
}) {
  if (IS_TAURI) {
    return invokeSend('compose.send', {
      accountId, account, email, mailbox, uid, messageId, sentMailbox, snippet, hasAttachments,
      remindDays, ownAddresses, cancelScheduledId,
    });
  }
  throw new Error('sendStaged: not supported outside Tauri');
}

// Same bytes for a message that is not going anywhere yet — a draft may still
// have no recipient, which the send-side builder rejects.
export async function buildDraftMime(account, email) {
  if (IS_TAURI) {
    return tauriInvoke('smtp_build_draft_mime', { account, email });
  }
  throw new Error('buildDraftMime: not supported outside Tauri');
}

export async function disconnect(account) {
  if (IS_TAURI) {
    return tauriInvoke('imap_disconnect', { account });
  }
  return httpRequest('/disconnect', {
    method: 'POST',
    body: JSON.stringify({ account }),
  });
}

// `messageIds`, parallel to `uids`, let the daemon move a message the source
// folder no longer holds from where it is; the reply's `found` names it.
// The vault's copies follow to the target, or to `copiesTo` ({ mailbox, uids },
// parallel to `uids`): an undo puts them back where they were listed.
export async function moveEmails(account, uids, sourceMailbox, targetMailbox, messageIds, copiesTo) {
  if (IS_TAURI) {
    return tauriInvoke('imap_move_emails', { account, uids, sourceMailbox, targetMailbox, messageIds, ...(copiesTo ? { copiesTo } : {}) });
  }
  return httpRequest('/move-emails', {
    method: 'POST',
    body: JSON.stringify({ account, uids, sourceMailbox, targetMailbox, messageIds }),
  });
}

export async function searchEmails(account, mailbox = 'INBOX', query, filters = {}) {
  if (IS_TAURI) {
    return bindNativeBatch(await tauriInvoke('imap_search_emails', { account, mailbox, query, filters }), account.id, mailbox);
  }
  return httpRequest('/search', {
    method: 'POST',
    body: JSON.stringify({ account, mailbox, query, filters }),
  });
}

/**
 * "Is this Message-ID anywhere on this account?" — every folder, one sweep.
 *
 * The question the gold "your only copy" row is built on and could not ask.
 * A message is routinely absent from the mailbox it was archived from and
 * entirely alive in All Mail, a label, or the Bin, so nothing derived from one
 * mailbox's uid set can claim the server lost it. This asks the server.
 *
 * @returns {Promise<{messageId: string, found: {mailbox: string, uid: number}[],
 *                    searched: string[], failed: string[], complete: boolean}>}
 *   `complete && !found.length` is the ONLY shape that proves absence.
 *   `failed` names the folders that would not open, so the app can say which.
 */
export async function findMessageId(account, messageId, { stopOnFirst = true } = {}) {
  return tauriInvoke('imap_find_message_id', { account, messageId, stopOnFirst });
}

// "Is the server copy gone?" for one vault message: the daemon reads its
// custody entry, sweeps every folder for the Message-ID and stamps the answer
// (`custody.probe_server_copy`). `messageId` and `fallbackEntry` are what the
// app's own row knows, for a message the custody store has no entry for.
export async function probeServerCopy(account, { accountId, mailbox, uid, messageId = null, fallbackEntry = null }) {
  return tauriInvoke('custody.probe_server_copy', { account, accountId, mailbox, uid, messageId, fallbackEntry });
}

// The one-time code in a mail's subject and text (`message.code`):
// `{code, needsBody}`, `needsBody` when the subject talks about a code that
// neither held, so the body is worth reading for it.
export async function messageCode(subject, text) {
  return tauriInvoke('message.code', { subject: subject || '', text: text || '' });
}

// Billing's code sign-in watch (`message.signin_watch.*`): the daemon looks for
// the mailed code in Inbox and Spam on a thread of its own, for 10 minutes or
// until it is found, and tells every window `signin-code-watch {email, state}`.
export async function signinWatchStart({ email, since, startedAt, accounts, requestIds = [] }) {
  return tauriInvoke('message.signin_watch.start', { email, since, startedAt, accounts, requestIds });
}
export async function signinWatchStop() {
  return tauriInvoke('message.signin_watch.stop', {});
}
export async function signinWatchStatus() {
  return tauriInvoke('message.signin_watch.status', {});
}
export async function signinWatchClaim(email) {
  return tauriInvoke('message.signin_watch.claim', { email });
}

// ── OAuth2 API functions ────────────────────────────────────────────────────

// `googleClient` ("thunderbird" | "mailvault") picks the Google app a new
// Google sign-in goes through; absent means the daemon's default.
export async function getOAuth2AuthUrl(email, provider, customClientId, tenantId, useGraph, googleClient) {
  if (IS_TAURI) {
    return tauriInvoke('oauth2_auth_url', {
      email: email || null,
      provider: provider || null,
      customClientId: customClientId || null,
      tenantId: tenantId || null,
      useGraph: useGraph || false,
      googleClient: googleClient || null,
    });
  }
  const params = email ? `?login_hint=${encodeURIComponent(email)}` : '';
  return httpRequest(`/oauth2/auth-url${params}`, { method: 'GET' });
}

/**
 * Which Google apps this build can sign in through.
 * `mailvault`: whether MailVault's own app is included in this build.
 * `default`: the app a new sign-in uses when none is chosen.
 * `thunderbirdClientId` / `mailvaultClientId`: the (public) client ids, to tell
 * which one an account's `oauth2ClientId` stamp names.
 *
 * @returns {Promise<{mailvault: boolean, default: string,
 *                    thunderbirdClientId?: string, mailvaultClientId?: string|null}>}
 */
export async function getGoogleClients() {
  if (IS_TAURI) {
    return tauriInvoke('oauth2_google_clients', {});
  }
  return { mailvault: false, default: 'thunderbird' };
}

// `expectEmail`, the address the user typed: the daemon answers
// `emailMatches` (is the signed-in mailbox that one, by identity) whenever the
// provider names the signed-in address.
export async function exchangeOAuth2Code(state, expectEmail) {
  if (IS_TAURI) {
    return tauriInvoke('oauth2_exchange', { state, expectEmail });
  }
  return httpRequest('/oauth2/exchange', {
    method: 'POST',
    body: JSON.stringify({ state, expectEmail }),
  });
}

// ── Bulk operations API ─────────────────────────────────────────────────────

export async function readPendingOperation() {
  if (IS_TAURI) {
    return tauriInvoke('read_pending_operation', {});
  }
  return null;
}

export async function savePendingOperation(operation) {
  if (IS_TAURI) {
    return tauriInvoke('save_pending_operation', { operation });
  }
}

export async function clearPendingOperation() {
  if (IS_TAURI) {
    return tauriInvoke('clear_pending_operation', {});
  }
}

// `bin: false` skips the daemon's deleted-mail bin copy: archive-and-delete,
// whose vault copies were verified first.
export async function bulkDeleteEmails(account, accountId, mailbox, uids, { bin = true } = {}) {
  if (IS_TAURI) {
    return tauriInvoke('bulk_delete_emails', {
      accountId,
      accountJson: JSON.stringify(account),
      mailbox,
      uids,
      bin,
    });
  }
}

// ── Folder management ─────────────────────────────────────────────────────
// The server half. `vaultRenameMailbox` is the local half of a rename: one
// pair per folder AND per descendant, because a server's RENAME moves a whole
// subtree in one command while the vault keeps a directory per full path.

export async function createMailbox(account, path) {
  return tauriInvoke('imap_create_mailbox', { account, path });
}

export async function renameMailbox(account, from, to) {
  return tauriInvoke('imap_rename_mailbox', { account, from, to });
}

export async function deleteMailbox(account, paths) {
  return tauriInvoke('imap_delete_mailbox', { account, paths });
}

export async function vaultRenameMailbox(accountId, accountEmail, pairs) {
  return tauriInvoke('vault_rename_mailbox', { accountId, accountEmail, pairs });
}

// The one-time adoption of Graph folders written under localized names: every
// legacy word -> its storage key, moved only when nothing already lives at the
// destination. Returns { adopted, skipped_both_exist, failed }.
export async function vaultAdoptMailboxDirs(accountId, accountEmail, pairs) {
  return tauriInvoke('vault_adopt_mailbox_dirs', { accountId, accountEmail, pairs });
}

// ── Graph API functions (personal Microsoft accounts) ─────────────────────
// Each takes the account (anything with its `id` and `email`) and names it to
// the daemon, which sends the account's own access token, refreshed when due
// (src-daemon/src/oauth_tokens.rs): the app never handles the token. The
// address lets Network Activity show the request as that account's.

const graphAccount = (account) => ({ accountId: account?.id, accountEmail: account?.email });

export async function graphListFolders(account) {
  return await tauriInvoke('graph_list_folders', { ...graphAccount(account) });
}

/**
 * Add Account and Reconnect check a token the sign-in just returned, before
 * the account is saved: the daemon holds nothing for it yet, so this one
 * call carries the token (part of the interactive sign-in, like the code
 * exchange that produced it).
 */
export async function graphProbeSignIn(accessToken, accountEmail) {
  return await tauriInvoke('graph_list_folders', { accessToken, accountEmail });
}

// `before`: list from that receivedDateTime backwards (see graphCursor.js).
export async function graphListMessages(account, folderId, top, skip, mailbox, before) {
  return await tauriInvoke('graph_list_messages', { ...graphAccount(account), folderId, mailbox, top, skip: skip || 0, ...(before ? { before } : {}) });
}

/** One uid per [graphId, internetMessageId] entry, from the ledger the backup shares. */
export async function graphAllocateUids(accountId, mailbox, entries) {
  return await tauriInvoke('graph_allocate_uids', { accountId, mailbox, entries });
}

export async function graphGetMessage(account, messageId) {
  return await tauriInvoke('graph_get_message', { ...graphAccount(account), messageId });
}

// `intent` as in fetchEmailLight: 'open' (default), 'backfill' or 'export'.
export async function graphCacheMime(account, messageId, mailbox, uid, intent = 'open') {
  const data = await tauriInvoke('graph_cache_mime', { ...graphAccount(account), messageId, mailbox, uid, intent });
  return data.email;
}

export async function graphSetRead(account, messageId, isRead) {
  return await tauriInvoke('graph_set_read', { ...graphAccount(account), messageId, isRead });
}

export async function graphSetFlagged(account, messageId, flagged) {
  return await tauriInvoke('graph_set_flagged', { ...graphAccount(account), messageId, flagged });
}

// `where` ({ mailbox, uid }) lets the daemon keep a copy in the deleted-mail
// bin first; without it nothing is kept.
export async function graphDeleteMessage(account, messageId, where = {}) {
  return await tauriInvoke('graph_delete_message', { ...where, ...graphAccount(account), messageId });
}

// Many messages of one (account, folder) in one call: `items` [{ uid, messageId }].
// The daemon paces them (and Graph's 429s), keeps a bin copy of each, and
// answers `{ done: [uid], failed: [{ uid, error }], binIds: { "<uid>": binId } }`;
// a message Graph no longer has counts as done. The account named is the one
// given, as for graphDeleteMessage.
export async function graphDeleteMessages(account, { accountId, mailbox, items } = {}) {
  return await tauriInvoke('graph_delete_messages', { accountId, mailbox, items, ...graphAccount(account) });
}

// `{ success, moved, done: [messageId], gone: [messageId], failed: [{ messageId, error }] }`:
// every message is tried, a failure never stops the rest. `gone`: no longer in
// the source (an earlier move landed). `filed` ({ uids, sourceMailbox,
// targetMailbox }, uids parallel to `messageIds`) lets the saved copies follow.
export async function graphMoveEmails(account, messageIds, targetFolderId, filed) {
  return await tauriInvoke('graph_move_emails', { ...graphAccount(account), messageIds, targetFolderId, ...filed });
}

export async function graphCreateFolder(account, displayName, parentFolderId = null) {
  return tauriInvoke('graph_create_folder', { ...graphAccount(account), displayName, parentFolderId });
}

export async function graphRenameFolder(account, folderId, displayName) {
  return tauriInvoke('graph_rename_folder', { ...graphAccount(account), folderId, displayName });
}

export async function graphMoveFolder(account, folderId, destinationId) {
  return tauriInvoke('graph_move_folder', { ...graphAccount(account), folderId, destinationId });
}

export async function graphDeleteFolder(account, folderId) {
  return tauriInvoke('graph_delete_folder', { ...graphAccount(account), folderId });
}

export async function resolveEmailSettings(domain) {
  if (IS_TAURI) {
    return tauriInvoke('resolve_email_settings', { domain });
  }
  throw new ApiError('DNS resolution requires desktop app', 0);
}

export async function dnsMailHealth(domain, newImapHost) {
  if (IS_TAURI) {
    return tauriInvoke('dns_mail_health', { domain, newImapHost });
  }
  throw new ApiError('DNS health check requires desktop app', 0);
}

/**
 * Which of these uids the vault actually holds. `expectedIds` is an optional
 * { [uid]: messageId } map: where a uid's file carries a different Message-ID
 * the copy is not this message, and it comes back as `mismatched` rather than
 * as verified. Omitting it verifies on the file's presence alone.
 */
export async function verifyArchivedEmails(accountId, mailbox, uids, expectedIds = null) {
  if (IS_TAURI) {
    return tauriInvoke('verify_archived_emails', { accountId, mailbox, uids, expectedIds });
  }
  return { verified: uids, missing: [], mismatched: [] };
}

// ── Local index ───────────────────────────────────────────────────────────────

export async function appendLocalIndex(accountId, mailbox, entries) {
  if (IS_TAURI) {
    const entriesJson = JSON.stringify(entries);
    return tauriInvoke('local_index_append', { accountId, mailbox, entriesJson });
  }
}

/**
 * Every durable copy of a message's read state, in one call: the vault file
 * name and its external-mirror copy, the custody entry, the header sidecar.
 * `changes` carry each message's full IMAP flag list. Rust does nothing for a
 * message the vault does not hold and says so in the counts it returns.
 */
export async function vaultApplyFlags(accountId, mailbox, accountEmail, changes) {
  if (IS_TAURI) {
    return tauriInvoke('vault_apply_flags', { accountId, mailbox, accountEmail, changes });
  }
  return { renamed: 0, mirrored: 0, index_patched: 0, sidecars_patched: 0 };
}

export async function removeFromLocalIndex(accountId, mailbox, uid) {
  if (IS_TAURI) {
    return tauriInvoke('local_index_remove', { accountId, mailbox, uid });
  }
}

export async function maildirDeleteMany(accountId, mailbox, uids) {
  if (IS_TAURI) {
    return tauriInvoke('maildir_delete_many', { accountId, mailbox, uids });
  }
  return { removed: 0 };
}

export async function backupPurgeUids(email, mailbox, uids) {
  if (IS_TAURI) {
    return tauriInvoke('backup_purge_uids', { email, mailbox, uids });
  }
  return { removed: 0, queued: 0 };
}

/**
 * Copy the vault files of `uids` into the external backup drive and check each
 * copy by Message-ID (daemon `backup_copy_uids`, through the shell's bookmark
 * forwarder). Answers `{ copied, verified, missing, mismatched, failed }`, each
 * a list of uids; only `verified` is proof the drive holds the message. Rejects
 * when the drive cannot be reached at all ("Backup folder unavailable").
 */
export async function backupCopyUids(accountId, email, mailbox, uids) {
  if (IS_TAURI) {
    return tauriInvoke('backup_copy_uids', { accountId, email, mailbox, uids });
  }
  // Without the desktop shell there is no drive: nothing is verified.
  return { copied: [], verified: [], missing: [], mismatched: [], failed: uids };
}

// ── Archive (& back up) & delete jobs ────────────────────────────────────────
// The three that go through the shell because the backup drive's
// security-scoped bookmark lives there (`abd_*` in src-tauri/src/abd.rs): the
// shell resolves and holds the drive for the job and forwards to the daemon
// with the resolved `mirrorRoot`. Every other `abd.*` call is a plain daemon
// RPC and goes through `services/abd.js` -> `daemonCall`.

/** The dry-run summary for a scope (`abd.summarize`, with the drive resolved for the backup mode). */
export async function abdSummarize(params) {
  if (IS_TAURI) {
    return tauriInvoke('abd_summarize', { params });
  }
  throw new ApiError('E_ABD_UNAVAILABLE: needs the desktop app', 0);
}

/** Start the job (`abd.start`). Rejects with an `E_ABD_*: ` coded message the catalog translates. */
export async function abdStart(params) {
  if (IS_TAURI) {
    return tauriInvoke('abd_start', { params });
  }
  throw new ApiError('E_ABD_UNAVAILABLE: needs the desktop app', 0);
}

/** Hand the daemon the backup drive again for a backup-mode job (`{ attached }`). */
export async function abdAttach(accountId) {
  if (IS_TAURI) {
    return tauriInvoke('abd_attach', { accountId });
  }
  return { attached: false };
}

/**
 * Uids of this mailbox present in the external backup mirror, or null when we
 * cannot tell (no location configured, or the drive is not connected). Null is
 * not an empty set — see backup_scan_uids.
 */
export async function backupScanUids(email, mailbox) {
  if (IS_TAURI) {
    return tauriInvoke('backup_scan_uids', { email, mailbox });
  }
  return null;
}

/**
 * The configured external backup location, or null when it cannot be read.
 * Only `status` is used here, and only to tell the two halves of
 * `backupScanUids` returning null apart: a drive that is not connected is
 * "unknown", a location that was never set up is "there is no such place".
 */
export async function backupGetExternalLocation() {
  if (IS_TAURI) {
    return tauriInvoke('backup_get_external_location');
  }
  return null;
}

/// Open a folder (or file) in the OS file manager. `open_file` is a Tauri
/// command, so it falls through the daemon routing table untouched.
export async function openPath(path) {
  return tauriInvoke('open_file', { path });
}

// ── Mail storage location (vault) ─────────────────────────────────────────────

export async function vaultGetStatus() {
  return tauriInvoke('vault_get_status', {});
}

/** Whether the custody store (what each stored message is) opened, and why not. */
export async function custodyStatus() {
  if (IS_TAURI) {
    return tauriInvoke('custody_status', {});
  }
  return { available: true, error: null, path: null };
}

/// Classify a folder the user picked, before committing to it.
export async function vaultInspectFolder(path) {
  return tauriInvoke('vault_inspect_folder', { path });
}

/// Point the app at a folder that already holds the mail.
export async function vaultAdopt(path) {
  return tauriInvoke('vault_adopt', { path });
}

/// Copy the mail to `path`, verify, delete the originals, switch over.
export async function vaultMoveTo(path) {
  return tauriInvoke('vault_move_to', { path });
}

/// Copy the mail back into the app's own storage, then drop the custom folder.
export async function vaultMoveToDefault() {
  return tauriInvoke('vault_move_to_default', {});
}

export async function vaultReset() {
  return tauriInvoke('vault_reset', {});
}

// ── Data transfer stats ─────────────────────────────────────────────────────

/// Per-account (or all-accounts, when accountId is omitted) up/down byte totals.
export async function getTransferStats(accountId = null) {
  return tauriInvoke('get_transfer_stats', accountId ? { accountId } : {});
}

// ── Backup ────────────────────────────────────────────────────────────────────

export async function backupRunAccount(accountId, accountJson, backupPath = null, skipFolders = 0, mailboxConcurrency = 1) {
  return tauriInvoke('backup_run_account', { accountId, accountJson, backupPath, skipFolders: skipFolders || null, mailboxConcurrency });
}

export async function backupStatus(accountId, accountJson, backupPath = null) {
  return tauriInvoke('backup_status', { accountId, accountJson, backupPath });
}

export async function backupCancel(accountId) {
  return tauriInvoke('backup_cancel', { accountId });
}

// `target` ({ accountId, mailbox, uid?, code? }) is what a click on the banner
// opens. A one-time code in it gives the banner Copy & delete and Delete
// (macOS); Rust has no catalog, so their titles travel with it.
export async function sendNotification(title, body, sound, target) {
  return tauriInvoke('send_notification', {
    title, body, ...(sound ? { sound } : {}), ...(target ? { target } : {}),
    ...(target?.code ? { actions: { copyDelete: t('codeBubble.copyDelete'), delete: t('common.delete') } } : {}),
  });
}

// Whether a new-mail banner is shown (`notify.decide`, decided in the daemon by
// src-core/src/notify_policy.rs): `{deliver, reason}` for
// `{accountId, folder, from, viewIds, focusHeld}`.
export async function notifyDecision(ctx) {
  return tauriInvoke('notify.decide', ctx);
}

// In-app lifecycle messages (`lifecycle.*`, decided in the daemon by
// src-core/src/lifecycle_mail.rs): `sync` takes the settings the decision reads
// and answers the rows to show; two record what was read or dismissed, and
// `reset_tips` forgets the delivered tips so they start over.
export async function lifecycleSync(state) {
  return tauriInvoke('lifecycle.sync', { state });
}
export async function lifecycleMarkSeen(id) {
  return tauriInvoke('lifecycle.mark_seen', { id });
}
export async function lifecycleDismiss(id) {
  return tauriInvoke('lifecycle.dismiss', { id });
}
/** The daily tips start over: the daemon forgets the tips it delivered. */
export async function lifecycleResetTips() {
  return tauriInvoke('lifecycle.reset_tips', {});
}
/** Lesson `n`, picked in Settings > Help, arrives now in the lessons' thread: `{ id, rows }`. */
export async function lifecycleDeliverTip(n, state) {
  return tauriInvoke('lifecycle.deliver_tip', { n, state });
}

export async function previewNotificationSound(sound) {
  return tauriInvoke('preview_notification_sound', { sound });
}

// ── Migration ────────────────────────────────────────────────────────────────

export async function startMigration(sourceAccount, destAccount, sourceTransport, destTransport, folderMappings, includeLocalArchive = false) {
  return await tauriInvoke('start_migration', {
    sourceAccount: JSON.stringify(sourceAccount),
    destAccount: JSON.stringify(destAccount),
    sourceTransport, destTransport, folderMappings, includeLocalArchive
  });
}

export async function cancelMigration() {
  return await tauriInvoke('cancel_migration');
}

// ── Restore (local → server) ────────────────────────────────────────────────

export async function startRestore(account, accountId, folders, mailboxConcurrency = 1) {
  return await tauriInvoke('start_restore', {
    account: typeof account === 'string' ? account : JSON.stringify(account),
    accountId,
    folders,
    mailboxConcurrency,
  });
}

export async function cancelRestore() {
  return await tauriInvoke('cancel_restore', {});
}

export async function countLocalFolder(accountId, mailbox) {
  return await tauriInvoke('count_local_folder', { accountId, mailbox });
}

// The vault-only folders an MBOX import made ("Import as a separate folder"),
// oldest first: `[{name, dir, kind, created, source}]`. Addressed by `name`.
export async function listLocalFolders(accountId) {
  return await tauriInvoke('list_local_folders', { accountId });
}

// Moves the folder's mail into the deleted bin, then removes the folder.
// Refusals carry a code prefix: E_NOT_LOCAL_FOLDER, E_LOCAL_FOLDER_NOT_EMPTY,
// E_BIN_CAPTURE, E_VAULT_UNAVAILABLE.
export async function deleteLocalFolder(accountId, name) {
  return await tauriInvoke('delete_local_folder', { accountId, name });
}

export async function pauseMigration() {
  return await tauriInvoke('pause_migration');
}

export async function resumeMigration(sourceAccount, destAccount, sourceTransport, destTransport) {
  return await tauriInvoke('resume_migration', {
    sourceAccount: JSON.stringify(sourceAccount),
    destAccount: JSON.stringify(destAccount),
    sourceTransport, destTransport
  });
}

export async function getMigrationState() {
  return await tauriInvoke('get_migration_state');
}

export async function clearMigrationState() {
  return await tauriInvoke('clear_migration_state_cmd');
}

export async function getFolderMappings(sourceAccount, destAccount, sourceTransport, destTransport) {
  return await tauriInvoke('get_folder_mappings', {
    sourceAccount: JSON.stringify(sourceAccount),
    destAccount: JSON.stringify(destAccount),
    sourceTransport, destTransport
  });
}

export async function countMigrationFolders(sourceAccount, sourceTransport, folderMappings) {
  return await tauriInvoke('count_migration_folders', {
    sourceAccount: JSON.stringify(sourceAccount),
    sourceTransport,
    folderMappings
  });
}

export async function removeMigratedEmails(incompleteMigration) {
  // Best-effort removal of migrated emails from destination.
  // Since we don't have individual UIDs of successfully migrated emails
  // stored in the frontend state, we cancel the migration (which stops
  // any in-progress work) and then clear state.
  // If removal fails, we surface the error so the UI can inform the user.
  const errors = [];
  try {
    await tauriInvoke('cancel_migration');
  } catch (e) {
    errors.push(e.toString());
  }
  // Always clear state regardless of removal success
  await clearMigrationState();
  if (errors.length > 0) {
    throw new Error(t('errors.removalPartiallyFailed', { errors: errors.join('; ') }));
  }
}
