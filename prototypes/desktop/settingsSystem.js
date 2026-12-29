import { RANGES } from '../../src/utils/netActivity.js';
import { settingsArchive } from './settingsArchive.js';
import { accountPolicies, backupWithSnapshot, cleanup } from './settingsPolicy.js';

const DAY = RANGES.day;
export const portablePasswords = ['Orchard sample', 'Sunrise sample', 'Pinecone sample'];

// Display metadata only. The demo never reads a key, file or passphrase.
function sampleCert(n) {
  const now = Math.floor(Date.now() / 1000);
  return {
    fingerprint: 'DEMOCERT' + n, name: 'Sample ' + n, emails: ['studio' + n + '@keys.example'], issuer: 'Sample issuer',
    notBefore: now - 86400, notAfter: now + 300 * 86400, canSign: true, canEncrypt: true,
  };
}
function sampleKey(n) {
  return {
    fingerprint: 'DEMO'.repeat(9) + String(n).padStart(4, '0'),
    userIds: ['Sample ' + n + ' <studio' + n + '@keys.example>'],
    created: Math.floor((Date.now() - (n + 1) * DAY) / 1000),
  };
}

function connections(accounts) {
  const tuples = [
    [2, 0, 'imap', 993, 'sync', 'DE', 621, 14220],
    [6, 0, 'smtp', 465, 'send', 'DE', 21821, 344],
    [12, 1, 'https', 443, 'backup', 'IE', 420167, 6235],
    [23, 1, 'dns', 53, 'sign-in', 'local', 92, 126],
    [45, 2, 'imap', 993, 'sync', 'US', 128, 0, 'Timed out'],
    [75, 2, 'https', 443, 'open message', 'US', 356, 65026],
    [96, 3, 'imap', 993, 'sync', 'SE', 4842, 186723],
    [196, 4, 'https', 443, 'unsubscribe', 'NL', 1126, 765],
    [2020, 0, 'https', 443, 'backup', 'IE', 1176842, 3406],
  ];
  return tuples.map(([minutes, i, protocol, port, purpose, country, bytesUp, bytesDown, result = 'ok']) => ({
    atMs: Date.now() - minutes * 60000,
    account: accounts[i]?.email,
    protocol,
    port,
    purpose,
    country,
    bytesUp,
    bytesDown,
    host: protocol + '.' + country.toLowerCase() + '.example',
    ip: '192.0.2.' + (i + 1),
    durationMs: result === 'ok' ? 42 + minutes : 5000,
    direction: 'out',
    result,
  }));
}
function queryNetwork(state, method, p) {
  if (method === 'net.retention') return { retention: state.retention };
  const since = Math.max(p.sinceMs || 0, Date.now() - RANGES[state.retention]);
  const events = state.connections.filter(
    (e) =>
      e.atMs >= since && (!p.account || p.account === e.account) && (!p.country || p.country === e.country),
  );
  const distinct = (arr, key) => [...new Set(arr.map((e) => e[key]))];
  const sum = (arr, key) => arr.reduce((n, e) => n + e[key], 0);
  if (method === 'net.activity') return { events };
  if (method === 'net.summary')
    return {
      hosts: distinct(events, 'host').length,
      accounts: distinct(events, 'account').filter(Boolean),
      sent: sum(events, 'bytesUp'),
      received: sum(events, 'bytesDown'),
    };
  if (method === 'net.geo')
    return {
      countries: distinct(events, 'country')
        .map((country) => {
          const rows = events.filter((e) => e.country === country);
          return {
            country,
            connections: rows.length,
            bytesUp: sum(rows, 'bytesUp'),
            bytesDown: sum(rows, 'bytesDown'),
            hosts: distinct(rows, 'host'),
          };
        })
        .sort((a, b) => b.connections - a.connections),
    };
}
function pending(accountId) {
  return {
    id: 'demo-pending',
    op: 'delete',
    accountId,
    mailbox: 'Archive',
    uids: [810002],
    attempts: 2,
    at: Date.now() - 480000,
    arg: {
      total: 2,
      messages: [
        { uid: 810001, subject: 'October catalogue', from: 'Paper House' },
        { uid: 810002, subject: 'November catalogue', from: 'Paper House' },
      ],
    },
    failures: { 810002: { message: 'Sample server timed out. Retry to finish.' } },
  };
}
function indexStatus(total, indexed = total) {
  const complete = indexed === total;
  return {
    available: true,
    state: complete ? 'ready' : 'indexing',
    firstPassDone: complete,
    indexed,
    total,
    sizeBytes: indexed * 14224,
    complete,
  };
}
function samples({ backend, mail }) {
  return {
    autostart: { supported: true, enabled: false, needsApproval: false },
    pending: pending(backend.accounts[0].id),
    format: { format: 'maildir', migration: null, blobs: false, leftover: false },
    retired: { bytes: 0, count: 0 },
    index: indexStatus(mail().length),
    keys: [sampleKey(1)],
    certs: { identities: [sampleCert(1)], contacts: [], issuers: [{ fingerprint: 'DEMOISSUER', name: 'Sizzle Media CA', domain: 'sizzlemedia.co', notAfter: 4102444800 }] },
    next: 2,
    retention: 'week',
    connections: connections(backend.accounts),
  };
}

const READS = new Set(['maildir_read', 'maildir_read_light', 'fetch_email_light']);
// `?signed=1`: every mail opens signed by a company whose issuer is not known.
const signed = () => new URLSearchParams(globalThis.location?.search).get('signed') === '1';
const sampleIssuer = { issuer: 'ZGVtbw==', signer: 'ZGVtbw==', domain: 'smokehouse.design', name: 'Smokehouse CA', fingerprint: '5D0C'.repeat(16) };

export function settingsSystem(ctx, state = samples(ctx)) {
  const { backend, mail, saved, emit } = ctx;
  const archive = settingsArchive(ctx, state);
  let timer;
  function schedule() {
    clearTimeout(timer);
    if (state.index.state !== 'indexing' && state.format.migration?.state !== 'running') return;
    timer = setTimeout(tick, 400);
    timer.unref?.();
  }
  function reportIndex(status) {
    state.index = status;
    emit('search-index-progress', status);
    schedule();
    return saved({ ok: true });
  }
  function reportFormat(job) {
    state.format.migration = job.state === 'done' ? null : job;
    emit('format-migration-progress', job);
    schedule();
    return saved(job);
  }
  function tick() {
    if (state.index.state === 'indexing') {
      const { indexed, total } = state.index;
      reportIndex(indexStatus(total, Math.min(total, indexed + Math.ceil(total / 12))));
    }
    const job = state.format.migration;
    if (job?.state !== 'running') return;
    job.done = Math.min(job.total, job.done + Math.ceil(job.total / 24));
    if (job.done === job.total) {
      job.active = false;
      job.state = 'done';
      if (job.oldFiles === 'retire') {
        state.retired.count += job.done;
        state.retired.bytes += job.done * 38412;
      }
    }
    reportFormat(job);
  }
  schedule();

  async function queue(method, p) {
    const result = await backend.invoke(method, p);
    if (!state.pending) return result;
    if (method === 'delete_queue.list') return [state.pending, ...result];
    if (
      (method === 'delete_queue.cancel' && p.id === state.pending.id) ||
      (method === 'delete_queue.run' && p.reason === 'manual')
    ) {
      if (method === 'delete_queue.run') {
        result.done++;
        result.attempted++;
      }
      state.pending = null;
      emit('delete-queue-changed', {});
      saved();
    }
    return result;
  }

  async function createPortable(p) {
    const password = String(portablePasswords.indexOf(p.passphrase) + 1);
    if (password === '0' || p.dest !== 'Studio USB') throw new Error('Choose a sample drive and password.');
    const phases = [
      'app',
      ...(p.copyConfig ? ['settings'] : []),
      ...(p.copyMail ? ['mail'] : []),
      'verifying',
    ];
    for (const phase of phases) {
      emit('portable-create-progress', {
        phase,
        done: phase === 'mail' ? 180 : 1,
        total: phase === 'mail' ? 218 : 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    const copy = handle('portable.preview.save', {
      drive: 'studio',
      password,
      config: p.copyConfig,
      mail: p.copyMail,
      remove: p.removeFromHost,
    });
    return { removedFromHost: copy.remove, simulated: true };
  }
  function handle(method, p) {
    if (signed() && READS.has(method)) {
      const signature = { state: 'unverified', reason: 'issuer', name: 'Nell Okafor', email: 'nell@smokehouse.design', issuer: sampleIssuer.name, trust: sampleIssuer };
      return backend.invoke(method, p).then((mail) => mail && { ...mail, smime: { encrypted: null, signature } });
    }
    const { format } = state;
    const vaultStatus = () => ({
      status: 'ready',
      platform: 'browser',
      simulated: true,
      displayPath: state.vaultPath || 'Browser demo vault',
      isCustom: !!state.vaultPath,
    });
    switch (method) {
      case 'policy.accounts':
        return accountPolicies(ctx, p);
      case 'backup.run_now':
        return backupWithSnapshot(ctx, p, state);
      case 'cleanup.status':
        return { running: false, lastRun: state.lastCleanup || null, nextDueAt: null };
      case 'cleanup.preview':
        return cleanup(ctx, state, true);
      case 'cleanup.run_now':
      case 'cleanup_run_now':
        return cleanup(ctx, state);
      case 'maildir_clear_cache': {
        const deletedCount = state.cacheCleared
          ? 0
          : mail().filter((row) => row.serverPresent && !row.vaultPresent).length;
        state.cacheCleared = true;
        return saved({ success: true, simulated: true, deletedCount });
      }
      case 'logs.set_verbosity':
        state.verbose = p.verbosity === 'verbose';
        state.logsCleared = false;
        return saved({ success: true });
      case 'read_logs':
        if (state.logsCleared) return '';
        return state.verbose
          ? '[demo] Synced November catalogue for rowan@primecut.studio'
          : '[demo] Synced one message. Subject and address hidden.';
      case 'clear_logs':
        state.logsCleared = true;
        return saved('Demo log cleared.');
      case 'import_backup':
        return backend.invoke(method, p).then((result) => ({ ...result, complete: !!result.success }));
      case 'export_backup':
        return archive.handle(method, p);
      case 'backup_validate_external_location':
        return backend.invoke('backup_get_external_location', {});
      case 'vault_get_status':
        return vaultStatus();
      case 'vault_inspect_folder':
        return { kind: 'empty', writable: true, path: p.path, simulated: true };
      case 'vault_move_to':
      case 'vault_move_to_default':
      case 'vault_adopt':
      case 'vault_reset':
        state.vaultPath = p.path || null;
        return saved({
          ...vaultStatus(),
          sourceRemoved: true,
          filesCopied: mail().filter((row) => row.vaultPresent).length,
        });
      case 'portable.status':
        return { portable: false };
      case 'portable.estimate':
        return { supported: true, freeBytes: 8192 * 1048576, neededBytes: 716 * 1048576 };
      case 'portable.create':
        return createPortable(p);
      case 'portable.preview.get':
        return state.portable || null;
      case 'portable.preview.clear':
        state.portable = null;
        return saved();
      case 'portable.preview.save':
        if (!['studio', 'travel'].includes(p.drive) || !['1', '2', '3'].includes(p.password))
          throw new Error('Choose a sample drive and password.');
        state.portable = {
          drive: p.drive,
          password: p.password,
          config: !!p.config,
          mail: !!(p.config && p.mail),
          remove: !!(p.config && p.mail && p.remove),
        };
        return saved(state.portable);
      case 'autostart_state':
        return state.autostart;
      case 'set_autostart':
        state.autostart = { supported: true, enabled: !!p.enabled, needsApproval: !!p.previewApproval };
        return saved(state.autostart);
      case 'delete_queue.list':
      case 'delete_queue.cancel':
      case 'delete_queue.run':
        return queue(method, p);
      case 'storage_format_get':
        return format;
      case 'storage_format_retired':
        return state.retired;
      case 'storage_format_purge_retired': {
        const previous = state.retired;
        state.retired = { bytes: 0, count: 0 };
        return saved(previous);
      }
      case 'storage_reclaim_space':
        format.blobs = false;
        return saved({ removed: 2, bytes: 6124 });
      case 'storage_format_convert':
        if (format.migration?.active) throw new Error('E_FORMAT_BUSY:');
        format.format = p.to;
        format.blobs = true;
        return reportFormat({
          jobId: 'conversion-' + Date.now(),
          to: p.to,
          oldFiles: p.oldFiles,
          state: 'running',
          active: true,
          done: 0,
          total: mail().filter((m) => m.vaultPresent).length,
          failed: 0,
          error: null,
        });
      case 'storage_format_pause':
      case 'storage_format_resume':
      case 'storage_format_cancel': {
        const job = format.migration;
        if (!job) throw new Error('E_FORMAT_NOT_FOUND:');
        job.state =
          method === 'storage_format_cancel'
            ? 'cancelled'
            : method === 'storage_format_resume'
              ? 'running'
              : 'paused';
        job.active = job.state !== 'cancelled';
        return reportFormat(job);
      }
      case 'search_index_status':
        return state.index;
      case 'search_index_configure':
        if (!p.config?.enabled || state.index.state !== 'off') return null;
        return reportIndex(indexStatus(mail().length, 0));
      case 'search_index_rebuild':
        return reportIndex(indexStatus(mail().length, 0));
      case 'search_index_destroy':
        return reportIndex({ ...indexStatus(0), state: 'off' });
      case 'pgp.list_keys':
        return { keys: state.keys };
      case 'pgp.import_key':
        if (p.armored !== 'Sample key') throw new Error('E_PGP_NOT_A_KEY');
        if (p.passphrase && p.passphrase !== 'sample') throw new Error('E_PGP_PASSPHRASE');
        state.keys.push(sampleKey(state.next++));
        return saved({ keys: state.keys });
      case 'pgp.remove_key':
        state.keys = state.keys.filter((k) => k.fingerprint !== p.fingerprint);
        return saved({ keys: state.keys });
      case 'smime.list':
        return state.certs;
      case 'smime.set_prefs':
        state.certs.prefs = { hideSubject: p.hideSubject, checkWithdrawn: p.checkWithdrawn };
        return saved(state.certs);
      case 'smime.withdrawn':
        return { state: 'off' };
      case 'smime.check':
        return { canSign: !!state.certs.identities.length, canEncrypt: !!state.certs.identities.length, missing: p.to || [] };
      case 'smime.import_identity':
        if (p.password !== 'sample') throw new Error('E_SMIME_PASSWORD');
        state.certs.identities.push(sampleCert(state.next++));
        return saved(state.certs);
      case 'smime.import_contact':
        state.certs.contacts.push(sampleCert(state.next++));
        return saved(state.certs);
      case 'smime.remove_identity':
        state.certs.identities = state.certs.identities.filter((c) => c.fingerprint !== p.fingerprint);
        return saved(state.certs);
      case 'smime.remove_contact':
        state.certs.contacts = state.certs.contacts.filter((c) => c.fingerprint !== p.fingerprint);
        return saved(state.certs);
      case 'smime.trust_issuer':
        state.certs.issuers = [...(state.certs.issuers || []), { ...sampleIssuer, domain: p.domain, notAfter: 4102444800 }];
        return saved(state.certs);
      case 'smime.distrust_issuer':
        state.certs.issuers = (state.certs.issuers || []).filter((i) => i.fingerprint !== p.fingerprint || i.domain !== p.domain);
        return saved(state.certs);
      case 'net.set_retention':
        if (!RANGES[p.retention]) throw new Error('Choose a retention period.');
        state.retention = p.retention;
        state.connections = state.connections.filter((e) => e.atMs >= Date.now() - RANGES[p.retention]);
        return saved({ retention: state.retention });
      default:
        if (method?.startsWith('abd.') || method?.startsWith('abd_')) return archive.handle(method, p);
        if (method?.startsWith('net.')) return queryNetwork(state, method, p);
    }
  }
  return {
    state,
    handle,
    stop: () => {
      clearTimeout(timer);
      archive.stop();
    },
  };
}
