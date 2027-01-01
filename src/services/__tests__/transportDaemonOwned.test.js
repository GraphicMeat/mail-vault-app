import { describe, it, expect, vi, beforeEach } from 'vitest';

const daemonCall = vi.fn();
vi.mock('../daemonClient.js', () => ({
  daemonCall: (...a) => daemonCall(...a),
  DaemonError: class DaemonError extends Error { constructor(m, code) { super(m); this.code = code; } },
}));

const { send, DAEMON_OWNED } = await import('../transport.js');
const declaredDaemonOwned = new Set(DAEMON_OWNED);
const { DaemonError } = await import('../daemonClient.js');
const { t } = await import('../../i18n/index.js');

describe('daemon-owned commands', () => {
  beforeEach(() => { daemonCall.mockReset(); DAEMON_OWNED.clear(); });

  it('routes account receipt cleanup directly to the daemon and propagates failure', async () => {
    const name = 'compose.receipts.remove_account';
    expect(declaredDaemonOwned.has(name)).toBe(true);
    DAEMON_OWNED.add(name);
    daemonCall.mockRejectedValue(new DaemonError('offline', -1));
    await expect(send(name, { accountId: 'a' })).rejects.toThrow();
    expect(daemonCall).toHaveBeenCalledExactlyOnceWith(name, { accountId: 'a' });
  });

  it('routes all draft methods without shell or network fallback', async () => {
    for (const method of ['drafts.save', 'drafts.list', 'drafts.discard']) {
      expect(declaredDaemonOwned.has(method)).toBe(true);
      DAEMON_OWNED.add(method);
      daemonCall.mockRejectedValueOnce(new Error('unknown completion'));
      await expect(send(method, { draftId: 'd' })).rejects.toThrow();
      expect(daemonCall).toHaveBeenLastCalledWith(method, { draftId: 'd' });
    }
  });

  // Sent uses this read to merge its cached replies into an open conversation.
  // Tauri registers daemon_rpc, not a native load_email_cache_window command.
  it('routes the Sent header window read to the daemon', async () => {
    const method = 'load_email_cache_window';
    expect(declaredDaemonOwned.has(method)).toBe(true);
    DAEMON_OWNED.add(method);
    const window = { emails: [{ uid: 9 }], totalCached: 1 };
    daemonCall.mockResolvedValueOnce(JSON.stringify(window));
    await expect(send(method, { accountId: 'a', mailbox: 'Sent', sinceMs: 1, minRows: 200 }))
      .resolves.toBe(JSON.stringify(window));
    expect(daemonCall).toHaveBeenCalledWith(method, { accountId: 'a', mailbox: 'Sent', sinceMs: 1, minRows: 200 });
  });

  // Move folder: the plan, the job and its controls are the daemon's alone.
  it('routes every folder_move method straight to the daemon and propagates failure', async () => {
    for (const method of ['folder_move.plan', 'folder_move.start', 'folder_move.pause', 'folder_move.resume',
      'folder_move.cancel', 'folder_move.discard', 'folder_move.status']) {
      expect(declaredDaemonOwned.has(method), method).toBe(true);
      DAEMON_OWNED.add(method);
      daemonCall.mockRejectedValueOnce(new Error('E_FOLDER_MOVE_RUNNING: j1'));
      await expect(send(method, { jobId: 'j1' })).rejects.toThrow(/^E_FOLDER_MOVE_RUNNING/);
      expect(daemonCall).toHaveBeenLastCalledWith(method, { jobId: 'j1' });
    }
  });

  it('routes sync observation methods before a heartbeat and propagates native failure', async () => {
    for (const [method, params] of [
      ['sync.probe', { op: 'check', accountId: 'a', mailbox: 'INBOX' }],
      ['folders.status', { op: 'invalidate', accountId: 'a' }],
      ['counts.unread', { op: 'rows', baseline: {}, presentation: { accounts: [] } }],
    ]) {
      expect(declaredDaemonOwned.has(method)).toBe(true);
      DAEMON_OWNED.add(method);
      daemonCall.mockResolvedValueOnce({ method });
      await expect(send(method, params)).resolves.toEqual({ method });
      daemonCall.mockRejectedValueOnce(new Error('native observation unavailable'));
      await expect(send(method, params)).rejects.toThrow('native observation unavailable');
      expect(daemonCall).toHaveBeenLastCalledWith(method, params);
    }
  });

  it('routes native account workflows directly and never decomposes an unknown completion', async () => {
    for(const method of ['accounts.add','accounts.update']) {
      expect(declaredDaemonOwned.has(method)).toBe(true);DAEMON_OWNED.add(method);
      daemonCall.mockRejectedValueOnce(new Error('unknown completion'));
      await expect(send(method,{id:'a'})).rejects.toThrow('unknown completion');
      expect(daemonCall).toHaveBeenLastCalledWith(method,{id:'a'});
    }
  });

  it('routes one native local removal without a shell fallback', async () => {
    const method = 'accounts.remove_local';
    expect(declaredDaemonOwned.has(method)).toBe(true);
    DAEMON_OWNED.add(method);
    daemonCall.mockRejectedValueOnce(new Error('unknown completion'));
    await expect(send(method, { accountId: 'a' })).rejects.toThrow('unknown completion');
    expect(daemonCall).toHaveBeenCalledExactlyOnceWith(method, { accountId: 'a' });
  });

  // The name regex in the next test only sees flat names; dotted ones are
  // checked by text. Track H: H5's settings call this after a mode change.
  it('owns storage.fetch_mode_changed (download modes)', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../transport.js', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('export const DAEMON_OWNED'), src.indexOf(']);', src.indexOf('export const DAEMON_OWNED')));
    expect(block).toContain("'storage.fetch_mode_changed'");
  });

  // Compose's send (handlers/compose.rs): dotted, no Tauri twin, so it must
  // reach the daemon under its own name or Send has nowhere to go.
  it('owns compose.stage and compose.send and routes each to the daemon', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../transport.js', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('export const DAEMON_OWNED'), src.indexOf(']);', src.indexOf('export const DAEMON_OWNED')));
    for (const n of ['compose.stage', 'compose.send']) {
      expect(block).toContain(`'${n}'`);
      DAEMON_OWNED.add(n);
      daemonCall.mockResolvedValue({ ok: n });
      await expect(send(n, { accountId: 'a', uid: 7 })).resolves.toEqual({ ok: n });
      expect(daemonCall).toHaveBeenLastCalledWith(n, { accountId: 'a', uid: 7 });
    }
  });

  // The Blitz module's ten render RPCs (dotted, so the flat-name list below
  // does not see them). Each one must route to the daemon under its own name.
  it('owns the ten render.* names and routes each to the daemon', async () => {
    const names = ['render.open', 'render.tile', 'render.hit', 'render.close', 'render.fonts',
      'render.textRuns', 'render.serialize', 'render.fold', 'render.image', 'render.inspect'];
    const src = (await import('node:fs')).readFileSync(new URL('../transport.js', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('export const DAEMON_OWNED'), src.indexOf(']);', src.indexOf('export const DAEMON_OWNED')));
    for (const n of names) {
      expect(block).toContain(`'${n}'`);
      DAEMON_OWNED.add(n); // the beforeEach clears the live set; restore the declared members
      daemonCall.mockResolvedValue({ ok: n });
      await expect(send(n, { docId: 3 })).resolves.toEqual({ ok: n });
      expect(daemonCall).toHaveBeenLastCalledWith(n, { docId: 3 });
    }
  });

  it('owns aliases.discover (send-as alias discovery)', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../transport.js', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('export const DAEMON_OWNED'), src.indexOf(']);', src.indexOf('export const DAEMON_OWNED')));
    expect(block).toContain("'aliases.discover'");
  });

  it('owns exactly the search index commands (phase 1) plus the vault read family and attachment cache (Task 2.6) plus the caches, ledger and journal (Task 2.7) plus the six simple vault writers (Task 2.8) plus custody and the three custody-backed vault writers (Task 2.9b) plus archive, bulk delete and verify (Task 3.5) plus the three insights snapshot commands (Task 3.7) plus fetch_remote_asset (Task 4.2) plus backup ZIP export/import (Task 4.4) plus mbox export/import (Task 4.6) plus migration and restore (Task 4.8) plus the IMAP read-path (Task 5.4a) plus the IMAP write-path and lifecycle (Task 5.4b) plus SMTP (Task 5.5) plus Graph (Task 5.6) plus OAuth2 (Task 5.7) plus DNS (Task 5.8) plus backup cancel (Phase 3 remainder, Task 6) plus daemon search (Task 5)', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../transport.js', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('export const DAEMON_OWNED'), src.indexOf(']);', src.indexOf('export const DAEMON_OWNED')));
    // Task 5.7: [a-z_]+ alone can't match 'oauth2_auth_url' etc. (the '2' isn't
    // in that class) -- widened to [a-z0-9_]+ so the new OAuth2 names are
    // actually captured, not silently skipped.
    const names = [...block.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort();
    expect(names).toEqual([
      'archive_emails',
      // Phase 3 remainder, Task 6: the per-account cancel token lives in the
      // daemon (`DaemonState.backup_runs`); the app's global one is deleted.
      'backup_cancel',
      'bulk_delete_emails',
      'cache_attachment', 'cached_attachment_path',
      'cancel_archive', 'cancel_bulk_delete', 'cancel_migration', 'cancel_restore',
      'clear_email_cache', 'clear_migration_state_cmd', 'clear_pending_operation',
      'count_local_folder', 'count_migration_folders',
      'custody_status',
      // MBOX import mode 3: the vault-only folders it creates, listed and
      // deleted by display name (2026-09-29).
      'delete_local_folder',
      'delete_mailbox_cache',
      'dns_mail_health',
      // The folder export of one message's attachments (2026-09-21): a
      // read of the .eml plus N writes, all of it daemon work.
      'export_attachments',
      'export_backup',
      'export_mbox_all',
      'fetch_remote_asset',
      'get_folder_mappings', 'get_migration_state',
      'graph_allocate_uids',
      'graph_cache_mime', 'graph_create_folder',
      'graph_delete_folder', 'graph_delete_message', 'graph_delete_messages',
      'graph_get_message',
      'graph_list_folders', 'graph_list_messages',
      'graph_move_emails', 'graph_move_folder',
      'graph_rename_folder',
      'graph_set_flagged', 'graph_set_read',
      'header_cache_month_histogram',
      'imap_check_mailbox_status', 'imap_create_mailbox', 'imap_delete_email', 'imap_delete_mailbox',
      'imap_disconnect', 'imap_ensure_sent_mailbox', 'imap_fetch_changed_flags', 'imap_fetch_headers_by_uids',
      'imap_find_message_id', 'imap_folder_status', 'imap_get_email', 'imap_get_email_light', 'imap_get_emails',
      'imap_get_mailboxes', 'imap_move_emails', 'imap_rename_mailbox', 'imap_search_all_uids', 'imap_search_emails',
      'imap_set_flags', 'imap_set_flags_batch', 'imap_test_connection',
      'import_backup',
      'import_mbox',
      'insights_begin_snapshot', 'insights_read_page', 'insights_release_snapshot',
      'list_cached_uids',
      'list_local_folders',
      'load_email_cache', 'load_email_cache_by_uids', 'load_email_cache_meta', 'load_email_cache_partial', 'load_email_cache_window',
      'load_graph_id_map', 'load_mailbox_cache',
      'local_index_append', 'local_index_read', 'local_index_remove',
      // Outlook / Thunderbird import (mail_import_job.rs)
      'mail_import_cancel', 'mail_import_discover', 'mail_import_scan', 'mail_import_start', 'mail_import_status',
      'mail_search_cancel', 'mail_search_start',
      'maildir_clear_cache', 'maildir_delete', 'maildir_delete_many',
      'maildir_exists', 'maildir_list',
      'maildir_migrate_email_dirs', 'maildir_migrate_json_to_eml',
      'maildir_orphan_stats',
      'maildir_purge_orphans',
      'maildir_read', 'maildir_read_attachment', 'maildir_read_attachments', 'maildir_read_light', 'maildir_read_light_batch', 'maildir_read_raw_source',
      'maildir_repair_generation',
      'maildir_set_flags', 'maildir_storage_stats',
      'maildir_store',
      // The MBOX import options dialog reads the file's head before asking
      // how to import it (2026-09-29).
      'mbox_probe',
      // "Import and restore to the server" is a daemon job: its five control
      // routes (2026-09-29).
      'mbox_upload_cancel', 'mbox_upload_discard', 'mbox_upload_pause', 'mbox_upload_resume', 'mbox_upload_status',
      'oauth2_auth_url', 'oauth2_exchange', 'oauth2_google_clients', 'oauth2_microsoft_personal', 'oauth2_refresh',
      // The attachment preview's text recognition (services/previewOcr.js).
      'ocr_recognize_lines',
      'op_journal_clear', 'op_journal_queue', 'op_journal_read',
      'pause_migration',
      'prefetch_attachments',
      'read_pending_operation',
      'remove_migrated_emails',
      'resolve_email_settings',
      'resume_migration',
      'save_email_cache', 'save_mailbox_cache', 'save_pending_operation',
      'search_index_configure', 'search_index_destroy', 'search_index_rebuild', 'search_index_status',
      'smtp_build_draft_mime', 'smtp_build_mime', 'smtp_send_email', 'smtp_test_connection',
      'start_migration', 'start_restore',
      // Settings > Storage > Message format: the vault's format and its
      // conversion job (Plan B, 2026-10-11).
      'storage_format_cancel', 'storage_format_convert', 'storage_format_get', 'storage_format_pause',
      'storage_format_purge_retired', 'storage_format_resume', 'storage_format_retired', 'storage_reclaim_space',
      // Settings > Backup: the copies not in the vault yet, counted and saved
      // by the daemon (Phase 5, 2026-09-29).
      'vault_gap_count', 'vault_gap_save',
      // The vault registry's reads (2026-09-23).
      'vault_light_rows', 'vault_rebind_uids', 'vault_rows', 'vault_search', 'vault_uid_sets',
      'verify_archived_emails',
    ]);
  });

  it('routes a member to the daemon under its own name with camelCase args, no heartbeat needed', async () => {
    DAEMON_OWNED.add('owned_cmd');
    daemonCall.mockResolvedValue({ ok: 1 });
    await expect(send('owned_cmd', { account_id: 'a', mailbox: 'INBOX' })).resolves.toEqual({ ok: 1 });
    expect(daemonCall).toHaveBeenCalledWith('owned_cmd', { accountId: 'a', mailbox: 'INBOX' });
  });

  it('rejects with errors.daemonUnavailable on NO_TAURI, never falling back to invoke', async () => {
    DAEMON_OWNED.add('owned_cmd');
    daemonCall.mockRejectedValue(new DaemonError('Tauri invoke not available', 'NO_TAURI'));
    const err = await send('owned_cmd', {}).catch((e) => e);
    expect(err.code).toBe('DAEMON_UNAVAILABLE');
    expect(err.message).toBe(t('errors.daemonUnavailable'));
  });

  it('rejects with errors.daemonUnavailable when the daemon_rpc marker comes through as an RPC_ERROR', async () => {
    // daemonClient.js is untouched (R2): a real pre-response daemon_rpc
    // failure surfaces here classified RPC_ERROR, not DAEMON_OFFLINE — the
    // message itself is the marker sendToDaemon must still catch.
    DAEMON_OWNED.add('owned_cmd');
    daemonCall.mockRejectedValue(new DaemonError('errors.daemonUnavailable', 'RPC_ERROR'));
    const err = await send('owned_cmd', {}).catch((e) => e);
    expect(err.code).toBe('DAEMON_UNAVAILABLE');
    expect(err.message).toBe(t('errors.daemonUnavailable'));
  });

  it('maps errors.daemonOutdated to the outdated catalog key regardless of the daemonClient code', async () => {
    DAEMON_OWNED.add('owned_cmd');
    daemonCall.mockRejectedValue(new DaemonError('errors.daemonOutdated', 'RPC_ERROR'));
    const err = await send('owned_cmd', {}).catch((e) => e);
    expect(err.code).toBe('DAEMON_OUTDATED');
    expect(err.message).toBe(t('errors.daemonOutdated'));
  });

  it('a daemon-side error containing "connection refused" passes through unchanged (C6: DAEMON_OFFLINE is no longer trusted)', async () => {
    DAEMON_OWNED.add('owned_cmd');
    const rpc = new DaemonError('IMAP connection refused', 'DAEMON_OFFLINE');
    daemonCall.mockRejectedValue(rpc);
    await expect(send('owned_cmd', {})).rejects.toBe(rpc);
  });

  it('passes a daemon-side error through unchanged', async () => {
    DAEMON_OWNED.add('owned_cmd');
    const rpc = new DaemonError('Missing request', 'RPC_ERROR');
    daemonCall.mockRejectedValue(rpc);
    await expect(send('owned_cmd', {})).rejects.toBe(rpc);
  });
});

// Actual trusted classifier boundaries used by the account/credential adapters.
describe('credential mutation compatibility classification', () => {
  it.each(['errors.daemonUnavailable', 'prefix errors.daemonOutdated suffix', 'METHOD_NOT_FOUND', 'connection refused'])('does not turn %s into unsupported authority', async (message) => {
    DAEMON_OWNED.add('credentials.save');
    daemonCall.mockRejectedValue(new DaemonError(message, 'RPC_ERROR'));
    const error = await send('credentials.save', { records: {} }).catch(e => e);
    expect(error.code).not.toBe('DAEMON_OUTDATED');
    if (message === 'errors.daemonUnavailable') expect(error.code).toBe('DAEMON_UNAVAILABLE');
  });
});
