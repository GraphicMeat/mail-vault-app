// Desktop's sender details popover (email/SenderInfoPopover.jsx) and insights panel
// (SenderInsightsPanel.jsx) as one phone sheet, opened from the viewer's sender: who it is, To and
// CC, the mailing list it came through (the body reply's `cc` and `listId`), and the engine's
// insights over the mail the phone holds (`mobile.sender.insights`, sender.rs). Reply starts a
// reply, as tapping the address in desktop's popover does.
import React, { useEffect, useState } from 'react';
import { displayText } from '../utils/bidiText.js';
import { daemonCall } from './transport.js';
import { useT } from './i18n.js';
import { useMobileStore } from './store.js';
import { formatDateOnly } from './format.js';
import Sheet from './Sheet.jsx';
import { useMask } from './privacy.jsx';
import { Button } from '../components/ui/Button.jsx';

const names = (list, mask) => (Array.isArray(list) ? list : [])
  .map((a) => mask(displayText(a?.name, '') || displayText(a?.address, ''), 'name'))
  .filter(Boolean)
  .join(', ');

function Stat({ label, children }) {
  return (
    <div className="mv-sender__stat">
      <dt>{label}</dt>
      <dd dir="auto">{children}</dd>
    </div>
  );
}

export default function SenderDetails({ row, body, onClose, onReply }) {
  const t = useT();
  const prefs = useMobileStore((s) => s.prefs);
  const name = displayText(row.fromName, '');
  const address = displayText(row.fromAddress, '');
  const [insights, setInsights] = useState(null);
  useEffect(() => {
    let live = true;
    if (!address) return undefined;
    daemonCall('mobile.sender.insights', { address }).then(
      (v) => { if (live) setInsights(v); },
      () => {},
    );
    return () => { live = false; };
  }, [address]);
  // Privacy mode (privacy.jsx): every party masked whole; the insights' lookup keeps the real address.
  const mask = useMask();
  const to = names(row.to, mask);
  const cc = names(body?.cc, mask);
  const listId = typeof body?.listId === 'string' ? body.listId.replace(/^<|>$/g, '') : '';
  const date = (ms) => (ms ? formatDateOnly(new Date(ms), prefs, { alwaysShowYear: true }) : '');
  const shown = insights && insights.total > 0 ? insights : null;
  const accounts = Array.isArray(shown?.accounts) ? shown.accounts : [];
  const topics = Array.isArray(shown?.topSubjects) ? shown.topSubjects : [];
  return (
    <Sheet kind="sheet" label={t('email.senderPopover.senderDetails')} onClose={onClose}>
      <div data-mv-sender-sheet className="mv-sender">
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title">{t('email.senderPopover.senderDetails')}</h2>
        <p className="mv-sender__who" dir="auto">
          {name && <strong>{mask(name, 'name')}</strong>}
          {address && <span>{mask(address, 'email')}</span>}
        </p>
        <div className="mv-sender__lines">
          {to && <p dir="auto">{t('email.header.to', { to })}</p>}
          {cc && <p dir="auto">{t('email.header.cc', { cc })}</p>}
          {listId && <p className="mv-sender__list" dir="auto">{t('email.viaList', { listName: listId })}</p>}
        </div>
        {shown && (
          <dl className="mv-sender__insights" data-mv-sender-insights aria-label={t('email.sender.senderInsights')}>
            <Stat label={t('email.sender.senderInsights')}>{t('insights.chart.counts', { received: shown.received, sent: shown.sent })}</Stat>
            {shown.firstMs && <Stat label={t('mobile.sender.firstContact')}>{date(shown.firstMs)}</Stat>}
            {shown.lastMs && <Stat label={t('contacts.sort.last')}>{date(shown.lastMs)}</Stat>}
            <Stat label={t('mobile.sender.frequency')}>
              {shown.perMonth > 0 ? t('mobile.sender.perMonth', { n: shown.perMonth }) : t('mobile.sender.lessThanMonthly')}
            </Stat>
            {topics.length > 0 && <Stat label={t('viewBuilder.topSubjects')}>{topics.map((s) => mask(s)).join(', ')}</Stat>}
            {accounts.length >= 2 && <Stat label={t('mobile.sender.seenIn')}>{accounts.map((a) => mask(a, 'email')).join(', ')}</Stat>}
          </dl>
        )}
        <div className="mv-acct__actions">
          <Button variant="secondary" size="touch" onClick={onClose}>{t('common.close')}</Button>
          <Button variant="primary" size="touch" onClick={onReply}>{t('emailActionBar.reply')}</Button>
        </div>
      </div>
    </Sheet>
  );
}
