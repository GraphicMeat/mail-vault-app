import React, { useEffect, useState } from 'react';
import { useT } from '../../src/i18n/index.js';
import { Clock, Database, Folder } from 'lucide-react';
import { DesktopNoticeCard } from '../../src/components/settings/views/DesktopNoticeView';
import { useSettingsStore, hasPremiumAccess, FETCH_MODES } from '../../src/stores/settingsStore';
import { formatBytes } from '../../src/utils/formatBytes';
import { StorageView as SharedStorage } from '../../src/components/settings/views/StorageView';
import { SearchIndexView } from '../../src/components/settings/views/SearchIndexView';
import { SegmentedChoice } from '../../src/components/ui/SegmentedChoice';
import { Button } from '../../src/components/ui/Button';
import { ToggleSwitch } from '../../src/components/ui/ToggleSwitch';
import { transferPolicy } from './settingsPolicy.js';
import { finishDownload, intervals, offlineStats, windowFor } from './mobileOffline.js';
import './mobileStorage.css';

const WINDOW_LABELS = ['mo1', 'mo3', 'mo6', 'year1', 'keepAllMail'];
const REBUILD_MS = 2600;
const MODES = {
  onDemand: ['modeOnDemand', 'Messages load when opened. Use Server search to find mail.'],
  keepRecent: [
    'modeKeepRecent',
    'Keep full messages available offline for the period you choose per account.',
  ],
  indexOnly: [
    'modeIndexOnly',
    'Keep the search index for your chosen period. Full messages load from the server when opened.',
  ],
  hoarder: [
    'modeHoarder',
    'Download all mail in every folder. Your previous time ranges are saved for Keep Recent.',
  ],
};

function useProgress(end, duration) {
  const [, tick] = useState(0);
  const remaining = (end || 0) - Date.now();
  const running = remaining > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick((n) => n + 1), 150);
    return () => clearInterval(timer);
  }, [running]);
  return running ? Math.max(0, 1 - remaining / duration) : 1;
}

function MobileIndex({ onUpgrade, settings, premium, indexTotal: total, indexBytes }) {
  const t = useT();
  const ratio = useProgress(settings.demoOfflineIndexEnd, REBUILD_MS);
  const bodies = settings.searchIndexBodies !== false;
  const attachments = premium && settings.searchIndexAttachments !== false;
  const images = attachments && settings.searchIndexImageText !== false;
  const android = globalThis.__MV_MOBILE_OS__ === 'android';
  const rebuild = () => useSettingsStore.setState({ demoOfflineIndexEnd: Date.now() + REBUILD_MS });
  return (
    <SearchIndexView
      enabled
      bodies={bodies}
      attachments={attachments}
      description={t('mobile.searchIndex.description')}
      hints={{
        bodies: t('mobile.searchIndex.bodiesHint'),
        attachments: (
          <>
            {t('mobile.searchIndex.attachmentsHint')} {!premium && <strong>{t('common.premium')}</strong>}
          </>
        ),
        imageText: (
          <span data-mv-image-recognition={android ? 'android' : 'vision'}>
            {android
              ? 'This demo simulates Android on-device text recognition for downloaded images.'
              : 'This demo simulates Apple Vision text recognition for downloaded images.'}
            {!premium ? (
              <strong> {t('common.premium')}</strong>
            ) : (
              !attachments && ' Turn on “Index attachment text” first.'
            )}
          </span>
        ),
      }}
      onBodies={() => {
        settings.setSearchIndexBodies(!bodies);
        rebuild();
      }}
      onAttachments={() => {
        if (!premium) return onUpgrade?.();
        settings.setSearchIndexAttachments(!attachments);
        rebuild();
      }}
      imageText={{
        value: images,
        disabled: premium && !attachments,
        onToggle: () => {
          if (!premium) return onUpgrade?.();
          settings.setSearchIndexImageText(!images);
          rebuild();
        },
      }}
      concurrency={{
        value: premium ? settings.searchMailboxConcurrency : 1,
        isPremium: premium,
        onChange: settings.setSearchMailboxConcurrency,
      }}
      info={{
        available: true,
        state: ratio < 1 ? 'indexing' : 'idle',
        indexed: Math.floor(ratio * total),
        total,
        sizeBytes: Math.floor(ratio * indexBytes),
      }}
      onRebuild={rebuild}
      onUpgrade={onUpgrade}
    >
      <p className="text-xs text-mail-text-muted mv-offline-hint">
        {settings.fetchMode === 'onDemand' ? (
          'Choose a download mode that keeps an index to try Offline search.'
        ) : (
          <>
            In {t('mobile.settings.offline')} search, try “warmer” for message text, “cobblestone” for a .txt
            attachment or “marigold” for a sample image.
          </>
        )}
      </p>
    </SearchIndexView>
  );
}

function Offline({ accounts, onUpgrade, settings, premium, entries, total, indexTotal }) {
  const t = useT();
  const mode = FETCH_MODES.includes(settings.fetchMode) ? settings.fetchMode : 'keepRecent';
  const indexOnly = mode === 'indexOnly';
  const hoarder = mode === 'hoarder';
  const job = settings.demoOfflineDownload;
  const progress = useProgress(job?.ends, job?.duration);
  const background = settings.backgroundDownload !== false;
  const [traffic, setTraffic] = useState({});
  const constrained = !!navigator.connection?.saveData;
  useEffect(() => {
    let active = true;
    window.__MAILVAULT_DEMO__.backend.invoke('get_transfer_stats', {}).then((stats) => {
      if (active) setTraffic(stats.accounts);
    });
    return () => {
      active = false;
    };
  }, []);
  const paused = (id) => {
    const policy = transferPolicy(
      settings.transferLimits?.[id],
      accounts.find((a) => a.id === id)?.imapHost,
      traffic[id]?.today,
    );
    return (
      constrained ||
      (policy.capEnabled && policy.down.limitBytes != null && policy.today.down >= policy.down.limitBytes)
    );
  };
  function update(patch = {}, manual = false, nextMode = mode) {
    const now = Date.now();
    const next = { ...finishDownload(settings, accounts, premium, now), ...patch };
    if (manual) next.demoOfflineCleared = false;
    const merged = { ...settings, ...next, fetchMode: nextMode };
    const targets = {};
    for (const { id } of accounts) {
      const current = windowFor(merged, id, premium, now);
      // A shorter window releases local copies. Widening it again queues the missing mail.
      next.demoOfflineSince[id] = current.loaded;
      if (!paused(id)) targets[id] = current.target;
    }
    if (
      nextMode !== 'onDemand' &&
      !merged.demoOfflineCleared &&
      (manual || merged.backgroundDownload !== false) &&
      Object.keys(targets).length
    ) {
      const duration = manual ? 1800 : 4200;
      next.demoOfflineDownload = { manual, targets, duration, ends: now + duration };
    }
    useSettingsStore.setState(next);
  }
  function choose(id, window) {
    if (window === 'all' && !premium) return onUpgrade?.();
    update({ demoOfflineWindows: { ...settings.demoOfflineWindows, [id]: window } });
  }
  function chooseMode(nextMode) {
    if (mode === nextMode) return;
    if (nextMode === 'hoarder' && !premium) return onUpgrade?.();
    settings.setFetchMode(nextMode);
    update({}, false, nextMode);
  }
  const options = Object.keys(intervals).map((value, i) => ({
    value,
    label: t('settings.storage.' + WINDOW_LABELS[i]),
  }));
  const allPaused = entries.length > 0 && entries.every(({ id }) => paused(id));
  const downloading = progress < 1;
  const modePicker = (
    <div data-testid="download-mode" data-mode={mode}>
      <h5 className="text-sm font-medium text-mail-text">{t('settings.storage.downloadMode')}</h5>
      <SegmentedChoice
        value={mode}
        label={t('settings.storage.downloadMode')}
        onChange={chooseMode}
        options={FETCH_MODES.map((value) => ({ value, label: t('settings.storage.' + MODES[value][0]) }))}
      />
      <p className="text-xs text-mail-text-muted">{MODES[mode][1]}</p>
      {!premium && <p className="text-xs text-mail-text-muted">{t('settings.storage.hoarderUpsell')}</p>}
    </div>
  );
  if (mode === 'onDemand') return <div data-mv-offline>{modePicker}</div>;
  const completeText = indexOnly ? indexTotal + ' messages indexed.' : total + ' messages available offline.';
  function downloadStatus() {
    if (constrained) return t('mobile.offline.lowData');
    if (allPaused) return 'Downloads are paused at the daily limit.';
    if (downloading) return t('mobile.offline.downloading');
    if (settings.demoOfflineCleared) return 'Offline mail was cleared. Download now to resume.';
    if (job || indexOnly) return completeText;
    return t('mobile.offline.hint');
  }
  return (
    <div data-mv-offline>
      {modePicker}
      <div className="mv-offline-toggle">
        <div>
          <div className="text-sm font-medium text-mail-text">{t('mobile.settings.downloadToggle')}</div>
          <p className="text-xs text-mail-text-muted">{t('mobile.settings.downloadHint')}</p>
        </div>
        <ToggleSwitch
          active={background}
          label={t('mobile.settings.downloadToggle')}
          onClick={() => {
            if (job?.manual && downloading) useSettingsStore.setState({ backgroundDownload: !background });
            else update({ backgroundDownload: !background });
          }}
        />
      </div>
      {!hoarder && (
        <h5 className="text-sm font-medium text-mail-text">
          {t(indexOnly ? 'settings.storage.indexWindow' : 'settings.storage.keepWindow')}
        </h5>
      )}
      {!premium && (
        <p className="text-xs text-mail-text-muted">
          {t('settings.storage.keepAllMail')} · {t('common.premium')}
        </p>
      )}
      {entries.map((entry) => (
        <div
          key={entry.id}
          data-mv-offline-account={entry.id}
          data-offline={entry.offline}
          data-indexed={entry.indexed}
          data-total={entry.count}
        >
          <div className="text-sm font-medium text-mail-text">{entry.label}</div>
          <p className="text-xs text-mail-text-muted">
            {indexOnly
              ? entry.indexed + ' of ' + entry.count + ' messages indexed'
              : t('mobile.offline.progress', { offline: entry.offline, total: entry.count })}{' '}
            · {formatBytes(entry.bytes)}
          </p>
          {!hoarder && (
            <SegmentedChoice
              value={entry.window}
              options={options}
              onChange={(value) => choose(entry.id, value)}
              label={t('mobile.offline.window', { account: entry.label })}
            />
          )}
          {entry.lapsed && (
            <p className="text-xs text-mail-text-muted" data-mv-offline-lapsed>
              {t('mobile.offline.allNeedsPremium')}
            </p>
          )}
          {!constrained && paused(entry.id) && (
            <p className="text-xs text-mail-warning">Daily download limit reached.</p>
          )}
        </div>
      ))}
      <div className="mv-offline-toggle">
        <div
          role="status"
          data-mv-download-status={
            allPaused
              ? 'paused'
              : downloading
                ? 'running'
                : job
                  ? 'complete'
                  : settings.demoOfflineCleared
                    ? 'cleared'
                    : 'idle'
          }
          className="text-xs text-mail-text-muted"
        >
          {downloadStatus()}
          {downloading && <progress aria-label={t('mobile.offline.downloading')} max="1" value={progress} />}
        </div>
        <Button
          size="sm"
          data-mv-download-now
          disabled={!entries.length || allPaused || (downloading && job.manual)}
          onClick={() => update({}, true)}
        >
          {t('mobile.offline.downloadNow')}
        </Button>
      </div>
    </div>
  );
}

function PhoneStorage({ accounts, onUpgrade, ...props }) {
  const t = useT();
  const settings = useSettingsStore();
  const premium = hasPremiumAccess(settings.billingProfile);
  const [messages] = useState(() => window.__MAILVAULT_DEMO__.backend.snapshot().messages);
  const job = settings.demoOfflineDownload;
  // Recalculate the downloaded set once when a job finishes. Jobs keep their
  // deadline in the demo database, including across navigation or reload.
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!job || job.ends <= Date.now()) return;
    const timer = setTimeout(() => refresh((n) => n + 1), job.ends - Date.now() + 10);
    return () => clearTimeout(timer);
  }, [job]);
  const stats = offlineStats(messages, accounts, settings, premium, Date.now());
  return (
    <SharedStorage
      {...props}
      status={t('mobile.offline.storage', { size: formatBytes(stats.totalBytes) })}
      statusNote={null}
      usage={
        <span data-mv-local-usage data-count={stats.total}>
          {formatBytes(stats.totalBytes)}{' '}
          {settings.fetchMode === 'indexOnly'
            ? '(' + stats.indexTotal + ' indexed, 0 full messages saved)'
            : t('settings.storage.emailsSavedParen', { count: stats.total })}
        </span>
      }
      downloadTitle={t('mobile.settings.offline')}
      download={
        <Offline accounts={accounts} onUpgrade={onUpgrade} settings={settings} premium={premium} {...stats} />
      }
      searchIndex={<MobileIndex onUpgrade={onUpgrade} settings={settings} premium={premium} {...stats} />}
    />
  );
}

export function StorageView({ phone, accounts, onUpgrade, ...props }) {
  return phone ? (
    <PhoneStorage {...props} accounts={accounts} onUpgrade={onUpgrade} />
  ) : (
    <SharedStorage {...props} />
  );
}

// The production route owns its phone controller. The demo installs its own
// controller here, keeping every destructive operation inside the disposable
// browser profile.
import { MobileDanger } from './MobileDanger';
import { ConfirmDialog } from '../../src/components/ConfirmDialog';
import { clearOfflineCache } from './mobileOffline.js';

export default function DemoStorage({ accounts, onUpgrade, deletedEmails }) {
  const t = useT();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function remove() {
    setBusy(true);
    try {
      const db = await import('../../src/services/db');
      for (const { id } of await db.listAccountsForRemoval()) {
        const result = await db.deleteAccount(id);
        if (result?.outcome !== 'complete' || result.accountId !== id) throw new Error('incomplete');
      }
      useSettingsStore.setState(clearOfflineCache(accounts));
      await window.__MAILVAULT_DEMO__.flush();
      window.location.reload();
    } catch {
      setBusy(false);
      setFailed(true);
    }
  }
  return (
    <PhoneStorage accounts={accounts} onUpgrade={onUpgrade}>
      {deletedEmails}
      <DesktopNoticeCard feature={t('settings.storage.advancedCustomStorageFolder')} icon={Folder} />
      <DesktopNoticeCard feature={t('settings.storage.formatLabel')} icon={Database} />
      <DesktopNoticeCard feature={t('settings.storage.autoCleanupHeading')} icon={Clock} />
      <MobileDanger
        accounts={accounts}
        onRemove={() => {
          setFailed(false);
          setConfirm(true);
        }}
      />
      <ConfirmDialog
        isOpen={confirm}
        onClose={() => !busy && setConfirm(false)}
        title="Remove all accounts?"
        description={
          <>
            This removes all accounts and offline mail from the shared mobile demo profile. Server mail is
            safe. You can add the accounts again.
            {failed && <span role="alert">Couldn’t remove all accounts.</span>}
          </>
        }
        confirmLabel="Remove all accounts"
        destructive
        loading={busy}
        onConfirm={remove}
      />
    </PhoneStorage>
  );
}
