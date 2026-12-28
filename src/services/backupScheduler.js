import { send } from './transport';
import { notify } from '../stores/focusStore';
import { useSettingsStore, hasPremiumAccess } from '../stores/settingsStore';
import { useBackupStore } from '../stores/backupStore';
import { useMailStore } from '../stores/mailStore';
import { IS_APPSTORE_BUILD } from '../utils/buildFlags';
import { t, tErr } from '../i18n/index.js';

const terminal = new Set(['success', 'degraded', 'failed', 'failed_credentials', 'cancelled', 'limit_reached', 'missing_account']);
const pending = new Map();
const observers = new Set();
let generation = 0;
let initialization;
let unlisteners = [];
let current;
let refresh;
let refreshNeeded = false;
let eventGeneration = 0;
let poll;
let doneTimer;
let lastProgressAt = 0;
let hostHydrated = false;
function retryAmbiguous() {
  for (const [accountId, waiter] of pending) {
    if (!waiter.ambiguous || waiter.retrying) continue;
    waiter.retrying = true;
    send('backup.run_now', { accountId, requestId: waiter.requestId }).then(() => { waiter.ambiguous = false; }).catch(() => {}).finally(() => { waiter.retrying = false; void requestRefresh(); });
  }
}
const presented = new Set();
const presentedRuns = new Set();
const stableKeyOf = o => `${o.intent?.runId}/${o.intent?.executionId}/${o.at}`;
const keyOf = o => `${current?.accessIncarnation}/${o.intent?.runId}/${o.intent?.executionId}/${o.at}`;
const remember = o => { presented.add(keyOf(o)); presentedRuns.add(stableKeyOf(o)); };
const hasHost = () => [...observers].some(o => o.present);
// One "Backup complete" per round, notification and modal alike: successes wait
// until nothing is active or queued.
let successBatch = [];
function flushSuccesses() {
  const v = current;
  if (!successBatch.length || !v || v.active || v.queue?.length || v.pendingAccess?.length) return;
  const round = successBatch; successBatch = [];
  offerAfterBackup(round);
  const batch = round.filter(b => b.notify);
  if (!batch.length) return;
  const count = batch.reduce((sum, b) => sum + b.count, 0);
  const title = batch.length === 1 ? t('svc.backupScheduler.completedTitle', { account: batch[0].account })
    : t('svc.backupScheduler.completedTitleMany', { count: batch.length });
  ignoreFailure(() => notify(title, t('svc.backupScheduler.completedCount', { count })));
}
const ignoreFailure = fn => { try { Promise.resolve(fn()).catch(() => {}); } catch { /* presentation cannot change a native result */ } };

function partialNotice(result) {
  const parts = [];
  if (result.errors > 0) parts.push(t('svc.backupScheduler.messageSCouldFetched', { entry: result.errors }));
  if (result.external_copy_ok === false) parts.push(t('svc.backupScheduler.failedCopyExternalBackup', { result: result.external_copy_failed_count || t('svc.backupScheduler.some') }));
  return t('svc.backupScheduler.emailsBackedUp', { entry: result.emails_backed_up || 0, parts: parts.join(' ') }).trim();
}
function resultFor(receipt) {
  if (!receipt || !terminal.has(receipt.status)) return null;
  if (receipt.status === 'success' && receipt.result?.success !== true) return null;
  if (receipt.status === 'missing_account') return { status: 'failed', message: t('errors.accountNotFound') };
  if (receipt.status === 'limit_reached') return { status: 'limit_reached', message: receipt.message ? tErr(receipt.message) : t('svc.backupScheduler.stoppedAtDailyLimit', { limit: Number.isFinite(receipt.terminal?.limit_bytes) ? Math.round(receipt.terminal.limit_bytes / (1024 * 1024)) : '' }) };
  const result = receipt.result;
  const degraded = receipt.status === 'success' && (result.errors > 0 || result.external_copy_ok === false || result.external_copy_failed_count > 0);
  // The daemon's words, or a key of ours for them.
  const why = receipt.message || result?.error_message || result?.external_copy_error;
  return { status: degraded ? 'degraded' : receipt.status, message: why ? tErr(why) : degraded ? partialNotice(result) : null };
}
function present(outcome) {
  if (!outcome.applied) return;
  const key = keyOf(outcome);
  if (presented.has(key) || presentedRuns.has(stableKeyOf(outcome))) return; remember(outcome);
  const result = resultFor(outcome); if (!result || !hasHost()) return;
  const settings = useSettingsStore.getState();
  const success = result.status === 'success';
  const partial = result.status === 'degraded';
  const account = useMailStore.getState().accounts.find(a => a.id === outcome.intent.accountId);
  const count = outcome.result?.emails_backed_up || 0;
  const batched = success && !result.message;
  if (success) {
    successBatch.push({
      account: account?.email || outcome.intent.accountId, count,
      manual: outcome.intent.manual, notify: batched && settings.backupNotifyOnSuccess,
    });
  }
  if ((success && !batched && settings.backupNotifyOnSuccess) || (!success && settings.backupNotifyOnFailure)) {
    const descriptor = outcome.presentation || {};
    const title = descriptor.titleKey || (success ? 'svc.backupScheduler.completedTitle' : partial ? 'svc.backupScheduler.partialTitle' : 'svc.backupScheduler.failedTitle');
    ignoreFailure(() => notify(t(title, { account: account?.email || outcome.intent.accountId }), result.message || t('svc.backupScheduler.completedCount', { count })));
  }
}
function offerAfterBackup(round) {
  const settings = useSettingsStore.getState();
  if (IS_APPSTORE_BUILD || hasPremiumAccess(settings.billingProfile)) return;
  const emailsBackedUp = round.reduce((sum, b) => sum + b.count, 0);
  ignoreFailure(async () => {
    const store = useBackupStore.getState();
    if (round.some(b => b.manual) && !settings.upsellBackupShown) {
      await settings.markUpsellBackupShown(); await store.setBackupUpsell({ emailsBackedUp });
    } else if (!(settings.shareGrant?.expiresAt > Date.now()) && Date.now() - (settings.shareUnlockLastShownAt || 0) > 7 * 86400000) {
      await settings.markShareUnlockShown(); await store.setShareUnlock({ emailsBackedUp });
    }
  });
}
function project(view) {
  const store = useBackupStore.getState();
  // A run held at a download limit is paused, not in line.
  const waiting = (view.queue || []).filter(i => !i.hold);
  store.setQueue(waiting.map(i => i.accountId));
  useBackupStore.setState({ nativeStatus: view });
  const active = view.active || view.pendingAccess?.[0];
  if (active) {
    clearTimeout(doneTimer);
    const old = useBackupStore.getState().activeBackup;
    if (old?.executionId !== active.executionId || old?.status !== active.stage) store.setActiveBackup({
      accountId: active.accountId, runId: active.runId, executionId: active.executionId,
      accountEmail: useMailStore.getState().accounts.find(a => a.id === active.accountId)?.email,
      active: true, done: false, status: active.stage, queueLength: waiting.length,
      completedEmails: 0, completedFolders: 0, totalFolders: 0,
    });
  } else {
    const old = useBackupStore.getState().activeBackup;
    const completed = (view.lastOutcomes || []).find(o => o.intent?.executionId === old?.executionId && o.applied);
    if (old && completed) {
      const revision = view.revision; const execution = old.executionId;
      store.setActiveBackup({ ...old, active: false, done: true, status: completed.status });
      clearTimeout(doneTimer);
      doneTimer = setTimeout(() => {
        if (current?.revision === revision && useBackupStore.getState().activeBackup?.executionId === execution) useBackupStore.getState().clearActiveBackup();
      }, 3000);
    } else if (old && !old.done) store.clearActiveBackup();
  }
}
function consume(view, query = false) {
  if (!view || !Number.isSafeInteger(view.revision) || typeof view.accessIncarnation !== 'string') return;
  if (current?.accessIncarnation !== view.accessIncarnation && !query) { void requestRefresh(); return; }
  if (current?.accessIncarnation === view.accessIncarnation && view.revision < current.revision) return;
  // Ledger events replace live fields but retain the coherent query's versioned projection.
  current = !query && current?.accessIncarnation === view.accessIncarnation ? { ...current, ...view } : view;
  useBackupStore.setState({ nativeError: null }); project(current);
  if (hasHost() && !hostHydrated) {
    for (const out of view.lastOutcomes || []) remember(out);
    hostHydrated = true;
  } else if (hasHost()) {
    for (const out of view.lastOutcomes || []) present(out);
    flushSuccesses();
  }
  for (const [accountId, waiter] of pending) {
    const receipt = view.requests?.[waiter.requestId];
    if (receipt?.accountId !== accountId) continue;
    const result = resultFor(receipt); if (!result) continue;
    pending.delete(accountId); waiter.resolve(result);
  }
  if (!pending.size) { clearInterval(poll); poll = null; maybeDetach(); }
}
function requestRefresh() {
  refreshNeeded = true;
  const owner = generation;
  if (refresh?.owner === owner) return refresh.promise;
  const previous = refresh;
  const job = { owner, promise: null }; refresh = job;
  job.promise = (async () => {
    if (previous) await previous.promise;
    while (refreshNeeded && owner === generation) {
      refreshNeeded = false; const eventAtStart = eventGeneration;
      try {
        const view = await send('backup.schedule.get', {});
        if (owner !== generation) return;
        if (eventAtStart !== eventGeneration) { refreshNeeded = true; continue; }
        consume(view, true);
      } catch { if (owner === generation) useBackupStore.setState({ nativeError: 'unavailable' }); }
    }
  })().finally(() => { if (refresh === job) refresh = null; });
  return job.promise;
}
function progress(payload) {
  const active = current?.active;
  if (!active || payload.account_id !== active.accountId || payload.runId !== active.runId || payload.executionId !== active.executionId) return;
  const old = useBackupStore.getState().activeBackup;
  // The step from verifying to downloading, or back, shows at once.
  const sameStep = !payload.to_check_in_folder === !old?.toCheckInFolder;
  if (payload.active !== false && sameStep && Date.now() - lastProgressAt < 2000) return;
  lastProgressAt = Date.now();
  if (!old || old.executionId !== active.executionId) return;
  useBackupStore.getState().setActiveBackup({ ...old, folder: payload.folder, totalFolders: payload.total_folders,
    completedFolders: payload.completed_folders, completedEmails: payload.completed_emails, missingInFolder: payload.missing_in_folder,
    checkedInFolder: payload.checked_in_folder || 0, toCheckInFolder: payload.to_check_in_folder || 0,
    doneFolders: payload.done_folders, openFolders: payload.open_folders, coverage: payload.coverage || old.coverage,
    // A terminal progress frame is display data, never a completion receipt.
    active: true, done: false,
  });
  if (payload.active === false) void requestRefresh();
}
async function ensure() {
  if (initialization) return initialization;
  const owner = ++generation;
  initialization = (async () => {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const registrations = await Promise.allSettled([
        listen('backup-schedule-changed', ({ payload }) => { if (owner !== generation) return; eventGeneration++; consume(payload); }),
        listen('backup-progress', ({ payload }) => { if (owner === generation) progress(payload); }),
        ...['daemon-reconnected', 'daemon-events-lagged', 'settings-changed'].map(name => listen(name, () => { if (owner === generation) { eventGeneration++; if (name !== 'settings-changed') retryAmbiguous(); void requestRefresh(); } })),
      ]);
      for (const result of registrations) if (result.status === 'fulfilled') {
        if (owner === generation) unlisteners.push(result.value); else result.value();
      }
    } catch { /* query reconciliation still works when listener installation fails */ }
    if (owner === generation) await requestRefresh();
  })();
  return initialization;
}
function maybeDetach() {
  if (observers.size || pending.size) return;
  generation++; unlisteners.splice(0).forEach(fn => ignoreFailure(fn));
  initialization = null; current = null; hostHydrated = false; successBatch = [];
  clearTimeout(doneTimer);
}
export const backupScheduler = {
  observe({ present = false } = {}) {
    const observer = { present }; observers.add(observer);
    if (present && current && !hostHydrated) { for (const out of current.lastOutcomes || []) remember(out); hostHydrated = true; }
    void ensure();
    return () => { observers.delete(observer); if (!hasHost()) hostHydrated = false; maybeDetach(); };
  },
  triggerManualBackup(accountId) {
    if (pending.has(accountId)) return pending.get(accountId).promise;
    let resolve; const promise = new Promise(done => { resolve = done; });
    const requestId = crypto.randomUUID(); pending.set(accountId, { requestId, resolve, promise });
    void ensure().then(async () => {
      try { await send('backup.run_now', { accountId, requestId }); } catch { const waiter = pending.get(accountId); if (waiter?.requestId === requestId) waiter.ambiguous = true; }
      await requestRefresh();
    }).catch(() => {});
    if (!poll) poll = setInterval(() => { retryAmbiguous(); void requestRefresh(); }, 2000);
    return promise;
  },
  isRunning(accountId) { return current?.active?.accountId === accountId || (current?.queue || []).some(i => i.accountId === accountId); },
  stopAll() { return send('backup.stop', {}).then(() => requestRefresh()); },
  status() { return send('backup.schedule.get', {}); },
  refresh: requestRefresh,
};
