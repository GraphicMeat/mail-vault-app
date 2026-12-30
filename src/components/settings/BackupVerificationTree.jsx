import { Button } from '../ui/Button';
import React, { useState } from 'react';
import { mailboxLabel, decodeImapUtf7 } from '../../utils/imapUtf7';
import { formatCount } from '../../utils/formatCount';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { LabelCopies } from './BackupCoverage';
import { useSettingsStore } from '../../stores/settingsStore';
import { useDrivePremiumLocked } from '../../hooks/useBackupsEntitled';

const CELL = 'py-1 px-2 text-right tabular-nums';

/** How many of the server's emails a place holds, and `+n` it keeps beyond them. */
function CountCell({ have, held, serverCount }) {
  const extra = held - have;
  return (
    <td className={CELL}>
      {serverCount > 0 && <span className={have >= serverCount ? 'text-mail-text' : 'text-mail-warning'}>{formatCount(have)}</span>}
      {extra > 0 && <span className="text-mail-text-muted"> +{formatCount(extra)}</span>}
      {!serverCount && !extra && <span className="text-mail-text-muted">0</span>}
    </td>
  );
}

function FolderRow({ folder, depth = 0, hasVault, hasExternal, defaultExpanded = false }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const hasChildren = folder.children?.length > 0;
  const isContainer = folder.server_count === 0 && folder.app_count === 0 && hasChildren;

  return (
    <>
      <tr className="text-xs border-b border-mail-border hover:bg-mail-surface-hover/50">
        <td className="py-1 pr-2">
          <div className="flex items-center" style={{ paddingLeft: depth * 16 }}>
            {hasChildren ? (
              <button onClick={() => setExpanded(!expanded)} aria-expanded={expanded} aria-label={mailboxLabel(folder.name) || decodeImapUtf7(folder.path)}
                className="p-0.5 -ml-1 mr-0.5 text-mail-text-muted hover:text-mail-text">
                {expanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
              </button>
            ) : (
              <span className="w-4" />
            )}
            <span className={`truncate ${isContainer ? 'text-mail-text-muted italic' : 'text-mail-text'}`}>
              {mailboxLabel(folder.name) || decodeImapUtf7(folder.path)}
            </span>
          </div>
        </td>
        {isContainer ? <td colSpan={1 + hasVault + hasExternal} /> : (
          <>
            <td className={`${CELL} text-mail-text`}>{formatCount(folder.server_count)}</td>
            {hasVault && <CountCell have={folder.app_have} held={folder.app_count} serverCount={folder.server_count} />}
            {hasExternal && <CountCell have={folder.external_have} held={folder.external_count} serverCount={folder.server_count} />}
          </>
        )}
      </tr>
      {expanded && hasChildren && folder.children.map(child => (
        <FolderRow key={child.path} folder={child} depth={depth + 1} hasVault={hasVault} hasExternal={hasExternal} />
      ))}
    </>
  );
}

/** What the server has against each place, folder by folder. The card's bars show the account's totals. */
export default function BackupVerificationTree({ data, onHide }) {
  const t = useT();
  const { total_server, total_app, total_external, total_app_have, total_external_have, exact, external_available, folders, unique } = data;
  // An archive lives in the backup folder: an empty vault is no gap.
  const hasVault = !data.archive;
  // Each email once, when every folder could be listed.
  const total = unique?.emails ?? total_server;
  // Without Premium (direct build) the daemon writes nothing to the drive, so
  // its count is paused, not failing.
  const driveLocked = useDrivePremiumLocked();
  const driveSet = useSettingsStore(s => !!s.externalBackupLocation);
  const externalPaused = driveLocked && (driveSet || external_available || total_external > 0);
  const hasExternal = !externalPaused && (external_available || total_external > 0);
  const extra = Math.max(hasVault ? total_app - total_app_have : 0, hasExternal ? total_external - total_external_have : 0);
  const has = (key, done) => (
    <div data-testid={`backup-verify-${key}`} className={done < total ? 'text-mail-warning' : ''}>
      {t(`settings.backup.verify.${key}`, { done: formatCount(done), total: formatCount(total) })}
    </div>
  );

  return (
    <div data-testid="backup-verification-tree" className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold text-mail-text">{t('settings.backup.verify.backupVerification')}</span>
        <Button variant="ghost" size="xs" className="p-0 text-xs" onClick={onHide}>{t('settings.backup.verify.hide')}</Button>
      </div>

      <div className="space-y-1 text-xs text-mail-text">
        {hasVault && has('vaultHas', unique?.vault ?? total_app_have)}
        {hasExternal && has('folderHas', unique?.copied ?? total_external_have)}
        <LabelCopies unique={unique} />
        {extra > 0 && <div className="text-mail-text-muted">{t('settings.backup.verify.extra', { count: extra, n: formatCount(extra) })}</div>}
        {externalPaused && <div className="text-mail-text-muted">{t('settings.backup.verify.externalPaused')}</div>}
        {!exact && <div className="text-mail-text-muted">{t('settings.backup.verify.approx')}</div>}
      </div>

      {folders.length > 0 && (
        <div className="max-h-48 overflow-y-auto rounded-lg border border-mail-border bg-mail-bg">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-mail-surface">
              <tr className="border-b border-mail-border text-mail-text-muted">
                <th className="py-1 px-2 text-left font-medium">{t('common.folder')}</th>
                <th className="py-1 px-2 text-right font-medium">{t('settings.backup.verify.server')}</th>
                {hasVault && <th className="py-1 px-2 text-right font-medium">{t('settings.backup.status.vault')}</th>}
                {hasExternal && <th className="py-1 px-2 text-right font-medium">{t('settings.backup.status.folder')}</th>}
              </tr>
            </thead>
            <tbody>
              {folders.map(f => (
                <FolderRow key={f.path} folder={f} hasVault={hasVault} hasExternal={hasExternal} defaultExpanded={folders.length <= 8} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
