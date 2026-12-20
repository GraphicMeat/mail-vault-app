import React, { useEffect, useRef, useState } from 'react';
import { Clock, Database, Folder, Trash2 } from 'lucide-react';
import { useT } from '../../i18n';
import { formatBytes } from '../../utils/formatBytes';
import { useMailStore } from '../../stores/mailStore';
import { FETCH_MODES, useSettingsStore } from '../../stores/settingsStore';
import { flushSafeStorage } from '../../stores/safeStorage';
import { daemonCall } from '../../mobile/transport';
import { StorageView, StorageUsageRow } from '../../components/settings/views/StorageView';
import { SearchIndexView } from '../../components/settings/views/SearchIndexView';
import { DesktopNoticeCard } from '../../components/settings/views/DesktopNoticeView';
import { Button } from '../../components/ui/Button';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch';
import { SegmentedChoice } from '../../components/ui/SegmentedChoice';
import { Sheet } from './Sheet';
import './mobileStorage.css';

const modes = {
  onDemand: ['settings.storage.modeOnDemand', 'mobile.offline.onDemand'],
  keepRecent: ['settings.storage.modeKeepRecent', 'mobile.storage.offlineHint'],
  indexOnly: ['settings.storage.modeIndexOnly', 'mobile.offline.indexOnly'],
  hoarder: ['settings.storage.modeHoarder', 'mobile.offline.hoarder'],
};
const windows = {
  '1m': 'settings.storage.mo1',
  '3m': 'settings.storage.mo3',
  '6m': 'settings.storage.mo6',
  '12m': 'settings.storage.year1',
  all: 'settings.storage.keepAllMail',
};

// A late poll must never overwrite a setting just changed. Keep measurements
// separate from preferences, and never estimate a download's progress.
function useStorage() {
  const [values, setValues] = useState({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const sequence = useRef(0);
  async function refresh() {
    const current = ++sequence.current;
    const [offline, usage, index, state] = await Promise.allSettled([
      daemonCall('mobile.offline.get'),
      daemonCall('mobile.storage.get'),
      daemonCall('mobile.search.status'),
      daemonCall('mobile.settings.get'),
    ]);
    if (sequence.current === current) {
      setValues({
        offline: offline.value,
        usage: usage.value,
        index: index.value,
        state: state.value,
        error: [offline, usage, index, state].some((r) => r.status === 'rejected'),
      });
    }
  }
  useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      if (!pending.current && !document.hidden) refresh();
    }, 4000);
    return () => {
      ++sequence.current;
      clearInterval(timer);
    };
  }, []);
  async function run(action) {
    if (pending.current) return false;
    pending.current = true;
    ++sequence.current;
    setBusy(true);
    setFailed(false);
    try {
      await action();
      return true;
    } catch {
      setFailed(true);
      return false;
    } finally {
      await refresh();
      pending.current = false;
      setBusy(false);
    }
  }
  // safeStorage writes just the changed key through mobile.prefs.set. If the
  // engine refuses it, reflect the actual persisted value on this screen.
  const save = (key, value) =>
    run(async () => {
      const previous = useSettingsStore.getState()[key];
      useSettingsStore.setState({ [key]: value });
      try {
        await flushSafeStorage();
      } catch (error) {
        const actual = await daemonCall('mobile.prefs.get').catch(() => null);
        useSettingsStore.setState({ [key]: actual?.[key] ?? previous });
        throw error;
      }
    });
  return { ...values, busy, failed, run, save };
}

function Offline({ engine, labels, mode, onUpgrade }) {
  const t = useT();
  const { busy, offline, run, save, state } = engine;
  if (!offline) return null;
  const { premium, accounts, network, cleared } = offline;
  const indexOnly = mode === 'indexOnly';
  const all = mode === 'hoarder';
  const capped = accounts.length > 0 && accounts.every((a) => a.capped);
  const pending = accounts.some((a) => a.foldersLeft || a.processed < a.messages);
  const hint = network.constrained
    ? 'mobile.offline.lowData'
    : capped
      ? 'mobile.offline.capped'
      : cleared
        ? 'mobile.offline.cleared'
        : pending
          ? 'mobile.offline.downloading'
          : indexOnly
            ? 'mobile.offline.indexOnly'
            : 'mobile.offline.hint';
  function chooseMode(value) {
    if (value === 'hoarder' && !premium) return onUpgrade?.();
    if (value !== mode) save('fetchMode', value);
  }
  function chooseWindow(accountId, window) {
    if (window === 'all' && !premium) return onUpgrade?.();
    run(() => daemonCall('mobile.offline.set', { accountId, window }));
  }
  return (
    <div data-mv-offline>
      <div data-testid="download-mode" data-mode={mode}>
        <h5 className="text-sm font-medium text-mail-text">{t('settings.storage.downloadMode')}</h5>
        <SegmentedChoice
          value={mode}
          label={t('settings.storage.downloadMode')}
          onChange={chooseMode}
          options={FETCH_MODES.map((value) => ({ value, label: t(modes[value][0]), disabled: busy }))}
        />
        <p className="text-xs text-mail-text-muted">{t(modes[mode][1])}</p>
        {!premium && <p className="text-xs text-mail-text-muted">{t('settings.storage.hoarderUpsell')}</p>}
      </div>
      {mode !== 'onDemand' && (
        <>
          <div className="mv-offline-toggle">
            <div>
              <div className="text-sm font-medium text-mail-text">{t('mobile.settings.downloadToggle')}</div>
              <p className="text-xs text-mail-text-muted">{t('mobile.settings.downloadHint')}</p>
            </div>
            <ToggleSwitch
              active={!!state && state.backgroundDownload !== false}
              disabled={busy || !state}
              label={t('mobile.settings.downloadToggle')}
              onClick={() =>
                run(() =>
                  daemonCall('mobile.settings.set', {
                    backgroundDownload: state.backgroundDownload === false,
                  }),
                )
              }
            />
          </div>
          {!all && (
            <h5 className="text-sm font-medium text-mail-text">
              {t(indexOnly ? 'settings.storage.indexWindow' : 'settings.storage.keepWindow')}
            </h5>
          )}
          {!all && !premium && (
            <p className="text-xs text-mail-text-muted">
              {t('settings.storage.keepAllMail')} · {t('common.premium')}
            </p>
          )}
          {accounts.map((entry) => {
            const label = labels.get(entry.accountId) || entry.accountId;
            return (
              <div data-mv-offline-account={entry.accountId} key={entry.accountId}>
                <div className="text-sm font-medium text-mail-text" dir="auto">
                  {label}
                </div>
                <p className="text-xs text-mail-text-muted">
                  {indexOnly
                    ? t('mobile.offline.processed', { count: entry.processed, total: entry.messages })
                    : t('mobile.offline.progress', { offline: entry.offline, total: entry.messages })}
                  {' · '}
                  {formatBytes(entry.bodiesBytes + entry.attachmentsBytes)}
                </p>
                {!all && (
                  <SegmentedChoice
                    value={entry.window}
                    label={t('mobile.offline.window', { account: label })}
                    options={Object.entries(windows).map(([value, key]) => ({
                      value,
                      label: t(key),
                      disabled: busy,
                    }))}
                    onChange={(value) => chooseWindow(entry.accountId, value)}
                  />
                )}
                {(all || entry.window === 'all') && entry.effectiveWindow !== 'all' && (
                  <p className="text-xs text-mail-text-muted" data-mv-offline-lapsed>
                    {t('mobile.offline.allNeedsPremium')}
                  </p>
                )}
                {entry.capped && <p className="text-xs text-mail-warning">{t('mobile.offline.capped')}</p>}
              </div>
            );
          })}
          <div className="mv-offline-toggle">
            <p role="status" className="text-xs text-mail-text-muted" data-mv-download-status>
              {t(hint)}
            </p>
            <Button
              size="sm"
              data-mv-download-now
              disabled={busy || !accounts.length || capped || network.constrained}
              onClick={() => run(() => daemonCall('mobile.offline.downloadNow'))}
            >
              {t('mobile.offline.downloadNow')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function Index({ engine, onUpgrade }) {
  const t = useT();
  const { busy, offline, index, run, save } = engine;
  const bodies = useSettingsStore((s) => s.searchIndexBodies !== false);
  const attachments = useSettingsStore((s) => s.searchIndexAttachments !== false);
  const images = useSettingsStore((s) => s.searchIndexImageText !== false);
  const concurrency = useSettingsStore((s) => s.searchMailboxConcurrency);
  const premium = !!offline?.premium;
  const supported = !!index?.imageTextSupported;
  return (
    <SearchIndexView
      enabled
      busy={busy || !offline}
      description={t('mobile.searchIndex.description')}
      hints={{
        bodies: t('mobile.searchIndex.bodiesHint'),
        attachments: (
          <>
            {t('mobile.searchIndex.attachmentsHint')} {!premium && <strong>{t('common.premium')}</strong>}
          </>
        ),
        imageText: (
          <>
            {t(supported ? 'mobile.searchIndex.imageHint' : 'mobile.searchIndex.noRecognition')}{' '}
            {supported && !premium && <strong>{t('common.premium')}</strong>}
          </>
        ),
      }}
      messages={{ recovering: t('mobile.searchIndex.unavailable') }}
      bodies={bodies}
      onBodies={() => save('searchIndexBodies', !bodies)}
      attachments={premium && attachments}
      onAttachments={() => (premium ? save('searchIndexAttachments', !attachments) : onUpgrade?.())}
      imageText={{
        value: supported && premium && attachments && images,
        disabled: busy || !offline || !supported || (premium && !attachments),
        onToggle: () => (premium ? save('searchIndexImageText', !images) : onUpgrade?.()),
      }}
      concurrency={{
        value: premium ? concurrency : 1,
        isPremium: premium,
        disabled: busy,
        onChange: (value) => save('searchMailboxConcurrency', value),
      }}
      info={index}
      onUpgrade={onUpgrade}
      onRebuild={() => run(() => daemonCall('mobile.search.rebuild'))}
    />
  );
}

function Danger({ engine, accounts }) {
  const t = useT();
  const [question, setQuestion] = useState(null);
  const { offline, busy, failed, run } = engine;
  const ids = accounts.map((a) => a.id);
  const disabled =
    busy ||
    !offline ||
    !ids.length ||
    offline.accounts.length !== ids.length ||
    offline.accounts.some((entry) => !ids.includes(entry.accountId));
  const remove = question?.remove;
  const label = t(remove ? 'mobile.offline.removeAccounts' : 'mobile.offline.clear');
  const close = () => {
    if (!busy) setQuestion(null);
  };
  async function confirm() {
    const done = await run(async () => {
      if (remove) {
        const result = await daemonCall('mobile.accounts.list');
        const known = new Set(result.accounts.map((a) => a.id));
        if (known.size !== question.ids.length || question.ids.some((id) => !known.has(id))) {
          throw new Error('Accounts changed');
        }
        for (const id of question.ids) await useMailStore.getState().removeAccount(id);
      } else {
        const result = await daemonCall('mobile.offline.clear', { accountIds: question.ids });
        if (!result?.cleared) throw new Error('Clear failed');
        useMailStore.getState().closeEmail();
      }
    });
    if (done || remove) setQuestion(null);
  }
  return (
    <section className="settings-section" data-testid="mobile-danger">
      <h4 className="font-semibold text-mail-danger flex items-center gap-2">
        <Trash2 size={18} />
        {t('settings.storage.dangerZone')}
      </h4>
      <div className="mt-4 grid gap-3">
        {offline?.cleared ? (
          <p role="status" className="text-sm text-mail-text">
            {t('mobile.offline.cleared')}
          </p>
        ) : (
          <Button
            variant="subtle"
            size="touch"
            disabled={disabled}
            onClick={() => setQuestion({ ids, remove: false })}
          >
            {t('mobile.offline.clear')}
          </Button>
        )}
        <Button
          variant="dangerTint"
          size="touch"
          disabled={disabled}
          onClick={() => setQuestion({ ids, remove: true })}
        >
          {t('mobile.offline.removeAccounts')}
        </Button>
      </div>
      {question && (
        <Sheet
          role="alertdialog"
          title={label}
          onClose={close}
          footer={
            <>
              <button type="button" disabled={busy} onClick={close} data-initial-focus>
                {t('common.cancel')}
              </button>
              <Button size="touch" variant="dangerTint" disabled={busy} onClick={confirm}>
                {label}
              </Button>
            </>
          }
        >
          <p>{t(remove ? 'mobile.offline.removeWarning' : 'mobile.offline.clearWarning')}</p>
          <ul className="mt-3 break-words">
            {accounts
              .filter((a) => question.ids.includes(a.id))
              .map((a) => (
                <li key={a.id} dir="auto">
                  {a.email}
                </li>
              ))}
          </ul>
          {failed && (
            <p role="alert" className="text-mail-danger">
              {t('mobile.settings.saveFailed')}
            </p>
          )}
        </Sheet>
      )}
    </section>
  );
}

export default function MobileStorage({ accounts, onUpgrade }) {
  const t = useT();
  const engine = useStorage();
  const { usage, offline } = engine;
  const mode = useSettingsStore((s) => s.fetchMode);
  const labels = new Map(accounts.map((a) => [a.id, a.displayName || a.name || a.email]));
  const count = offline?.accounts.reduce((sum, a) => sum + a.offline, 0) || 0;
  const status = engine.error
    ? t('mobile.offline.loadFailed')
    : usage
      ? t('mobile.offline.storage', { size: formatBytes(usage.totalBytes) })
      : t('settings.storage.calculating');
  return (
    <StorageView
      status={status}
      statusNote={null}
      downloadTitle={t('mobile.settings.offline')}
      download={
        <>
          {(engine.failed || engine.error) && (
            <p className="text-sm text-mail-danger" role="alert">
              {t(engine.failed ? 'mobile.settings.saveFailed' : 'mobile.offline.loadFailed')}
            </p>
          )}
          <Offline
            engine={engine}
            labels={labels}
            mode={FETCH_MODES.includes(mode) ? mode : 'keepRecent'}
            onUpgrade={onUpgrade}
          />
        </>
      }
      usage={
        usage && offline ? (
          <span data-mv-local-usage data-count={count}>
            {formatBytes(usage.totalBytes)} {t('settings.storage.emailsSavedParen', { count })}
          </span>
        ) : (
          t(engine.error ? 'settings.storage.usageUnavailable' : 'settings.storage.calculating')
        )
      }
      usageExtras={
        usage && (
          <details>
            <summary className="text-sm text-mail-text">{t('mobile.storage.database')}</summary>
            <StorageUsageRow label={t('mobile.storage.database')} value={formatBytes(usage.databaseBytes)} />
            <StorageUsageRow label={t('settings.searchIndex.title')} value={formatBytes(usage.searchBytes)} />
            <StorageUsageRow label={t('settings.tab.logs')} value={formatBytes(usage.logsBytes)} />
            <StorageUsageRow
              label={t('mobile.storage.cache')}
              hint={t('mobile.storage.cacheHint')}
              value={formatBytes(usage.cacheBytes)}
            />
          </details>
        )
      }
      searchIndex={<Index engine={engine} onUpgrade={onUpgrade} />}
    >
      <DesktopNoticeCard feature={t('settings.storage.advancedCustomStorageFolder')} icon={Folder} />
      <DesktopNoticeCard feature={t('settings.storage.formatLabel')} icon={Database} />
      <DesktopNoticeCard feature={t('settings.storage.autoCleanupHeading')} icon={Clock} />
      <Danger engine={engine} accounts={accounts} />
    </StorageView>
  );
}
