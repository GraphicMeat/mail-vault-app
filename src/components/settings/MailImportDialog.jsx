import React, { useEffect, useId, useState } from 'react';
import { FileArchive, FolderOpen, Loader } from 'lucide-react';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { EmailSelector, useAccountSections } from '../ui/EmailSelector';
import { useT } from '../../i18n/index.js';
import { getCachedMailboxEntry } from '../../services/db';
import { decodeImapUtf7 } from '../../utils/imapUtf7';
import { formatCount } from '../../utils/formatCount';
import * as mailImport from '../../services/mailImport';

const MODES = [
  { id: 'local', titleKey: 'mailImport.modeLocal', hintKey: 'mailImport.modeLocalHint' },
  { id: 'folders', titleKey: 'mailImport.modeFolders', hintKey: 'mailImport.modeFoldersHint' },
];

const OUTLOOK_KINDS = new Set(['pst', 'ost', 'olm']);

// The listing's own path, verbatim: the daemon keys folders by it.
const inboxOf = (list) => list.find((m) => m.specialUse === '\\Inbox' || m.path.toUpperCase() === 'INBOX')?.path || 'INBOX';
const baseName = (path) => String(path).split(/[\\/]/).filter(Boolean).pop() || String(path);

/**
 * Import from Outlook or Thunderbird. Collects choices only: the source (an
 * Outlook file, a Thunderbird profile folder, or one discovery found), what
 * the daemon's scan read of it, the account, the mode and, for the existing
 * folders, where mail with no matching folder goes. `mail_import_start`
 * answers with a job id at once; `onStarted` gets it and the corner chip
 * (MailImportProgress) follows the job.
 *
 * On the sandboxed Mac build the daemon may read only what the user picked,
 * so a discovered path it is refused opens the panel there instead.
 */
export default function MailImportDialog({ accounts, defaultAccountId, onCancel, onStarted }) {
  const t = useT();
  const id = useId();
  const [found, setFound] = useState(null);
  const [step, setStep] = useState('source'); // source | scanning | options
  const [source, setSource] = useState(null); // { path, scan }
  const [scanning, setScanning] = useState(null); // the path being read
  const [error, setError] = useState(null); // catalog key
  const [accountId, setAccountId] = useState(defaultAccountId);
  const [mode, setMode] = useState('local');
  const [folders, setFolders] = useState(null);
  const [fallback, setFallback] = useState('INBOX');
  const [ticked, setTicked] = useState([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    mailImport.discover().then((d) => { if (live) setFound(d || null); }, () => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    let live = true;
    setFolders(null);
    getCachedMailboxEntry(accountId).then((entry) => {
      if (!live) return;
      // A refresh that failed empties `mailboxes`; the daemon then routes by
      // lastKnownGoodMailboxes, so the picker offers the same list.
      const list = (entry?.mailboxes?.length ? entry.mailboxes : entry?.lastKnownGoodMailboxes || [])
        .filter((m) => m.path && !m.noselect && !m.local);
      setFolders(list.map((m) => m.path));
      setFallback(inboxOf(list));
    }, () => { if (live) { setFolders([]); setFallback('INBOX'); } });
    return () => { live = false; };
  }, [accountId]);

  const accountRows = useAccountSections(accounts);

  // `repick`: when the daemon may not read the path (an unpicked one on the
  // sandboxed build), the panel opened there; its pick is read instead.
  const read = async (path, repick) => {
    setError(null);
    setScanning(path);
    setStep('scanning');
    try {
      const scan = await mailImport.scan(path);
      setSource({ path, scan });
      setTicked((scan?.accounts || []).map((a) => a.id));
      setStep('options');
    } catch (e) {
      console.warn('[mailImport] scan refused:', e?.message || e);
      if (repick && mailImport.isAccessProblem(e)) {
        setStep('source');
        const picked = await repick(path).catch(() => null);
        if (picked) await read(picked);
        return;
      }
      setError(mailImport.errorKey(e));
      setStep('source');
    }
  };

  const pick = (picker, defaultPath) => async () => {
    setError(null);
    const path = await picker(defaultPath).catch((e) => { console.warn('[mailImport] pick failed:', e); return null; });
    if (path) await read(path);
  };
  const pickOutlook = pick(mailImport.pickOutlookFile, found?.outlookDirs?.[0]);
  const pickThunderbird = pick(mailImport.pickThunderbirdFolder, found?.thunderbirdRoots?.[0]);
  const quickPick = (candidate) => () => read(candidate.path,
    OUTLOOK_KINDS.has(candidate.kind) ? mailImport.pickOutlookFile : mailImport.pickThunderbirdFolder);

  const scan = source?.scan;
  const manyAccounts = (scan?.accounts?.length || 0) > 1;
  const toggle = (accountKey) => setTicked((cur) => (cur.includes(accountKey) ? cur.filter((k) => k !== accountKey) : [...cur, accountKey]));
  // Into the existing folders, the daemon routes by the account's folder
  // list: Start waits for it, and an account with none yet (never synced)
  // can only import as separate folders.
  const noFolders = mode === 'local' && Array.isArray(folders) && folders.length === 0;
  const foldersReady = mode !== 'local' || (Array.isArray(folders) && folders.length > 0);
  const canStart = step === 'options' && !busy && foldersReady && (!manyAccounts || ticked.length > 0);

  const startImport = async () => {
    setBusy(true);
    setError(null);
    const params = {
      sourcePath: source.path, accountId, mode,
      ...(mode === 'local' ? { fallbackMailbox: fallback } : {}),
      // Keep the scan's order, whatever order the boxes were ticked in.
      ...(manyAccounts ? { sourceAccounts: scan.accounts.map((a) => a.id).filter((k) => ticked.includes(k)) } : {}),
    };
    try {
      const reply = await mailImport.start(params);
      onStarted?.({ jobId: reply?.jobId, accountId, mode });
    } catch (e) {
      console.warn('[mailImport] start refused:', e?.message || e);
      setError(mailImport.errorKey(e));
      setBusy(false);
    }
  };

  const options = folders && !folders.includes(fallback) ? [fallback, ...folders] : folders || [fallback];

  return (
    <Dialog
      open
      onClose={onCancel}
      size="md"
      title={t('settings.backup.restore.importOutlookThunderbird')}
      data-testid="mail-import-dialog"
      footer={(
        <>
          <Button variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
          {step === 'options' && (
            <Button variant="primary" disabled={!canStart} onClick={startImport} data-testid="mail-import-start">
              {t('mailImport.start')}
            </Button>
          )}
        </>
      )}
    >
      {step === 'source' && (
        <>
          <div className="flex flex-col gap-2">
            <Button variant="subtle" size="lg" fullWidth className="py-3 justify-start" onClick={pickOutlook} data-testid="mail-import-pick-outlook">
              <FileArchive size={18} />{t('mailImport.chooseOutlook')}
            </Button>
            <Button variant="subtle" size="lg" fullWidth className="py-3 justify-start" onClick={pickThunderbird} data-testid="mail-import-pick-thunderbird">
              <FolderOpen size={18} />{t('mailImport.chooseThunderbird')}
            </Button>
          </div>
          {found?.candidates?.length > 0 && (
            <div>
              <p className="mb-1 text-sm text-mail-text-muted">{t('mailImport.found')}</p>
              <div className="flex flex-col gap-1">
                {found.candidates.map((c) => (
                  <Button key={c.path} variant="ghost" fullWidth className="justify-start text-left min-w-0" title={c.path}
                    onClick={quickPick(c)} data-testid="mail-import-candidate" data-path={c.path}>
                    <span className="block min-w-0">
                      <span className="block truncate">{c.label || baseName(c.path)}</span>
                      <span className="block truncate text-xs font-normal text-mail-text-muted">{t(`mailImport.kind.${c.kind}`)}</span>
                    </span>
                  </Button>
                ))}
              </div>
            </div>
          )}
          <p className="text-xs text-mail-text-muted" data-testid="mail-import-new-outlook">{t('mailImport.newOutlookNote')}</p>
        </>
      )}

      {step === 'scanning' && (
        <p role="status" className="flex items-center gap-2 text-sm text-mail-text-muted">
          <Loader size={16} className="animate-spin" />{t('mailImport.scanning', { name: baseName(scanning) })}
        </p>
      )}

      {step === 'options' && scan && (
        <>
          <div data-testid="mail-import-summary" className="bg-mail-surface border border-mail-border rounded-lg px-3 py-2.5 text-sm">
            <p className="font-medium text-mail-text break-words">{baseName(source.path)}</p>
            <p className="text-xs text-mail-text-muted">{t(`mailImport.kind.${scan.kind}`)}</p>
            <p className="mt-1 text-xs text-mail-text-muted">
              {t('mailImport.summaryFolders', { folders: formatCount(scan.folders?.length || 0) })}
              {' · '}
              {typeof scan.total === 'number'
                ? t('mailImport.summaryMessages', { messages: formatCount(scan.total) })
                : t('mailImport.summaryMessagesUnknown')}
            </p>
            <Button variant="link" size="xs" className="mt-1 px-0" onClick={() => { setSource(null); setStep('source'); }} data-testid="mail-import-change-source">
              {t('mailImport.changeSource')}
            </Button>
          </div>

          {manyAccounts && (
            <fieldset>
              <legend className="mb-1 text-sm text-mail-text-muted">{t('mailImport.sourceAccounts')}</legend>
              <div className="flex flex-col gap-1">
                {scan.accounts.map((a) => (
                  <label key={a.id} className="flex items-center gap-2 text-sm text-mail-text cursor-pointer">
                    <input type="checkbox" checked={ticked.includes(a.id)} onChange={() => toggle(a.id)} className="custom-checkbox" />
                    <span className="truncate">{a.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div>
            <label htmlFor={`${id}-account`} className="block mb-1 text-sm text-mail-text-muted">{t('mailImport.account')}</label>
            <EmailSelector id={`${id}-account`} testId="mail-import-account" ariaLabel={t('mailImport.account')}
              value={accountId} sections={accountRows} onChange={setAccountId} />
          </div>

          <div className="flex flex-col gap-2">
            {MODES.map((m) => (
              <Button key={m.id} variant={mode === m.id ? 'accentTint' : 'subtle'} size="lg" fullWidth className="py-3 text-left justify-start"
                aria-pressed={mode === m.id} onClick={() => setMode(m.id)} data-testid={`mail-import-mode-${m.id}`}>
                <span className="block">
                  {t(m.titleKey)}
                  <span className="block text-xs font-normal opacity-80 mt-0.5">{t(m.hintKey)}</span>
                </span>
              </Button>
            ))}
          </div>

          {noFolders && (
            <p className="text-sm text-mail-text-muted" data-testid="mail-import-no-folders">{t('errors.E_MAIL_IMPORT_NO_FOLDERS')}</p>
          )}

          {mode === 'local' && !noFolders && (
            <div>
              <label htmlFor={`${id}-fallback`} className="block mb-1 text-sm text-mail-text-muted">{t('mailImport.fallback')}</label>
              <select id={`${id}-fallback`} value={fallback} onChange={(e) => setFallback(e.target.value)} data-testid="mail-import-fallback"
                className="w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg text-sm text-mail-text focus:border-mail-accent">
                {options.map((path) => <option key={path} value={path}>{decodeImapUtf7(path)}</option>)}
              </select>
            </div>
          )}
        </>
      )}

      {error && <p role="alert" className="text-sm text-mail-danger" data-testid="mail-import-error">{t(error)}</p>}
    </Dialog>
  );
}
