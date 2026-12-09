import React from 'react';
import { HardDrive, RefreshCw } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { formatCount } from '../../utils/formatCount';

const HIDDEN = { visibility: 'hidden' };

/**
 * The local cache catching up with the mailbox: "N of M downloaded" over a thin bar. `reserved` keeps
 * its height once it has shown (invisible, out of the accessibility tree), so the next account with
 * nothing to download does not pull the sidebar up and push it back down on every switch.
 * `idleLabel` (the bottom bar) names the mail count while nothing downloads; elsewhere an idle
 * progress is only a reserved gap.
 */
export function DownloadProgress({ totalEmails, cachedCount, filling, spinning = filling, reserved = false, idleLabel = false }) {
  const t = useT();
  const counting = totalEmails > 0;
  const lineShown = filling || (idleLabel && counting);
  if (!lineShown && !reserved) return null;
  const label = filling
    ? t('sidebar.emailsDownloaded', { cachedCount: formatCount(cachedCount), totalEmails: formatCount(totalEmails) })
    : t('sidebar.emails', { totalEmails: formatCount(totalEmails) });
  return <>
    <div className="sidebar-mail-count" style={lineShown ? undefined : HIDDEN} aria-hidden={lineShown ? undefined : 'true'}>
      <HardDrive size={12} />
      <span className="sidebar-mail-count-label">{label}</span>
      {spinning && lineShown && <RefreshCw size={10} className="sidebar-mail-count-spin animate-spin text-mail-accent-text" />}
    </div>
    {filling ? <div className="sidebar-fill-track" role="progressbar" aria-valuemin={0} aria-valuemax={totalEmails} aria-valuenow={Math.min(cachedCount, totalEmails)}>
      <div className="sidebar-fill-bar" style={{ width: `${Math.min(100, (cachedCount / totalEmails) * 100)}%` }} />
    </div> : reserved && <div className="sidebar-fill-track" style={HIDDEN} aria-hidden="true" />}
  </>;
}
