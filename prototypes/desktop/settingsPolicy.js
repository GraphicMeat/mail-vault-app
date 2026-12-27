// UI-level equivalents of the desktop fetch and transfer policies. They read
// the simulated account's persisted settings and the demo's traffic totals.
const MB = 1024 * 1024;
function fetchPolicy(settings, id) {
  if (settings.hiddenAccounts?.[id]) return null;
  const mode = settings.fetchModes?.[id] || settings.fetchMode || 'keepRecent';
  const windowMonths = settings.localCacheDurationMonths ?? 3;
  const keep = mode === 'onDemand' ? 'none' : mode === 'hoarder' || windowMonths === 0 ? 'all' : 'since';
  const date = new Date();
  date.setMonth(date.getMonth() - windowMonths);
  return {
    mode,
    windowMonths,
    keep,
    keepSinceMs: keep === 'since' ? date.getTime() : null,
    recentWindowMonths: mode === 'keepRecent' ? windowMonths : 0,
    vaultHoldsCopies: mode === 'keepRecent' || mode === 'hoarder',
    hoarderPremium: !!settings.fetchModePremium,
  };
}
export function transferPolicy(config = {}, host, today = { down: 0, up: 0 }) {
  const gmail = /^imap\.(gmail|googlemail)\.com$/i.test(host);
  const capEnabled = !!config.capEnabled;
  const warnEnabled = config.warnEnabled !== false;
  function side(value, on, off) {
    const defaultCapOn = gmail ? on * MB : null;
    const defaultCapOff = gmail ? off * MB : null;
    return {
      defaultCapOn,
      defaultCapOff,
      isProviderDefault: gmail && value == null,
      limitBytes: value ?? (capEnabled ? defaultCapOn : defaultCapOff),
    };
  }
  const down = side(config.dailyDownLimitBytes, 2000, 2500);
  const up = side(config.dailyUpLimitBytes, 500, 500);
  let warning = null;
  if (warnEnabled) {
    for (const [direction, used, limit] of [
      ['download', today.down, down.limitBytes],
      ['upload', today.up, up.limitBytes],
    ]) {
      const fraction = limit ? used / limit : 0;
      if (fraction >= 0.8 && (!warning || fraction > warning.fraction)) warning = { direction, fraction };
    }
  }
  return { gmail, capEnabled, warnEnabled, down, up, today, warning };
}
async function config(rpc) {
  const { values } = await rpc('settings.get', { keys: ['mailvault-settings'] });
  return values?.['mailvault-settings']?.state || {};
}
export async function accountPolicies({ rpc, backend }, params) {
  const settings = await config(rpc);
  const stats = await backend.invoke('get_transfer_stats', {});
  const accounts = {};
  for (const { id, imapHost } of params.accounts || []) {
    accounts[id] = {
      fetch: fetchPolicy(settings, id),
      transfer: transferPolicy(
        settings.transferLimits?.[id],
        imapHost,
        stats.accounts[id]?.today || { down: 0, up: 0 },
      ),
    };
  }
  return { accounts };
}

// The app's manual backup RPC reports completion synchronously in the demo.
// Respect idempotent retries and the cadence selected in Time Capsule.
export async function backupWithSnapshot({ rpc, backend, saved }, params, state) {
  const { accountId, requestId } = params;
  const settings = await config(rpc);
  const account = backend.accounts.find((a) => a.id === accountId);
  const { accounts } = await backend.invoke('get_transfer_stats', { accountId });
  const transfer = transferPolicy(
    settings.transferLimits?.[accountId],
    account?.imapHost,
    accounts[accountId]?.today,
  );
  const previewPaused =
    transfer.capEnabled &&
    transfer.down.limitBytes != null &&
    transfer.today.down >= transfer.down.limitBytes;
  const schedule = settings.backupSchedules?.[accountId];
  const response = await rpc('backup.run_now', {
    ...params,
    previewPaused,
    previewArchivedOnly: (schedule?.scope || settings.backupScope) !== 'all',
    previewFolders: schedule?.folders,
  });
  // The demo finishes a queued backup synchronously. Mirror the daemon's
  // pause state for the account card, including a successful retry.
  if (response.status === 'limit_reached' || response.status === 'queued') {
    const { useSettingsStore } = await import('../../src/stores/settingsStore');
    const paused = response.status === 'limit_reached';
    useSettingsStore.setState(({ backupState }) => ({
      backupState: {
        ...backupState,
        [accountId]: {
          ...backupState[accountId],
          lastStatus: paused ? 'limit' : 'success',
          lastError: paused ? response.message : null,
        },
      },
    }));
  }
  if (response.status !== 'queued') return response;
  if (settings.snapshotAutoEnabled === false) return response;
  const prior = state.lastSnapshot?.[accountId];
  const cadence = settings.snapshotCadence;
  const days = cadence === 'daily' ? 1 : cadence === 'weekly' ? 7 : 0;
  if (prior && (prior.requestId === requestId || Date.now() - prior.time < days * 86400000)) return response;
  await rpc('snapshot.create_from_maildir', { accountId });
  state.lastSnapshot ??= {};
  state.lastSnapshot[accountId] = { requestId, time: Date.now() };
  return saved(response);
}

// A manual cleanup evaluates the same rules as the Settings preview. Process
// a message at most once even when more than one enabled rule matches it.
export async function cleanup({ rpc, backend, mail, emit, saved }, state, preview = false) {
  const settings = await config(rpc);
  const rules = (settings.cleanupRules || []).filter((rule) => rule.enabled);
  const targets = new Map();
  const matches = [];
  const rows = mail().filter((row) => row.serverPresent && row.mailbox !== 'Drafts');
  for (const rule of rules) {
    const cutoff = new Date();
    if (rule.unit === 'months') cutoff.setMonth(cutoff.getMonth() - rule.age);
    else cutoff.setDate(cutoff.getDate() - rule.age);
    const selected = rows.filter(
      (m) =>
        (rule.account === 'all' ||
          m.accountId === rule.account ||
          backend.accounts.find((a) => a.id === m.accountId)?.email === rule.account) &&
        (rule.folder === 'all' || rule.folder === m.mailbox) &&
        Date.parse(m.date) < cutoff.getTime(),
    );
    for (const row of selected) if (!targets.has(row.id)) targets.set(row.id, { row, action: rule.action });
    matches.push({ id: rule.id, matched: selected.length });
  }
  const lastRun = { archived: 0, deleted: 0, skipped: 0, at: Date.now() };
  if (!preview) emit('cleanup-run', { state: 'running' });
  for (const { row, action } of targets.values()) {
    const { accountId, mailbox, uid, messageId } = row;
    const request = { accountId, mailbox, uids: [uid] };
    if (action === 'archive-then-delete') {
      if (!preview) {
        await backend.invoke('archive_emails', request);
        const { verified } = await backend.invoke('verify_archived_emails', {
          ...request,
          expectedIds: { [uid]: messageId },
        });
        if (!verified.includes(uid)) {
          lastRun.skipped++;
          continue;
        }
      }
      lastRun.archived++;
    }
    if (!preview) await backend.invoke('imap_delete_email', { accountId, mailbox, uid, mode: 'trash' });
    lastRun.deleted++;
  }
  if (preview) return { ...lastRun, ran: true, rules: matches };
  state.lastCleanup = lastRun;
  emit('cleanup-run', { state: 'done', ran: true, lastRun });
  return saved({ started: true, simulated: true });
}
