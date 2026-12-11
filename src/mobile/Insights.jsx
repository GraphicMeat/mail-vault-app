// Desktop's Insights (components/insights/InsightsPage.jsx, ActivityCalendar, SenderList) on the
// phone: a full-screen layer from the folder drawer. The engine answers from core's Insights model
// over the phone's headers (`mobile.insights.query` / `.messages`, engine insights.rs), so the
// counts match desktop's; the page draws the totals, the activity by day as bars, and the senders.
// A sender opens its matching messages; a message opens in the viewer.
import React, { useEffect, useMemo, useState } from 'react';
import { daemonCall } from './transport.js';
import { formatEmailDate } from './format.js';
import { useT } from './i18n.js';
import { useMask } from './privacy.jsx';
import { BackButton } from './icons.jsx';
import { displayText } from '../utils/bidiText.js';

const RANGES = { '30d': 30, '90d': 90, '12m': 365 };
const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Desktop's query for a preset range ending today, in this phone's time zone. */
export function insightsQuery({ range = '12m', direction = 'received', hideAutomated = false, now = new Date() } = {}) {
  const start = new Date(now);
  start.setDate(start.getDate() - (RANGES[range] ?? 365) + 1);
  let timeZone = 'UTC';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { /* UTC */ }
  return {
    accountIds: [], startDate: day(start), endDate: day(now), timeZone, direction,
    senderAddress: null, hideAutomated, timelineBucket: range === '12m' ? 'week' : 'day', senderSort: 'count',
  };
}

export default function Insights({ onOpen, onClose }) {
  const t = useT();
  const mask = useMask();
  const [range, setRange] = useState('12m');
  const [direction, setDirection] = useState('received');
  const [hideAutomated, setHideAutomated] = useState(false);
  const [state, setState] = useState({ status: 'loading', result: null });
  const [sender, setSender] = useState(null);
  const [matches, setMatches] = useState(null);
  const query = useMemo(() => insightsQuery({ range, direction, hideAutomated }), [range, direction, hideAutomated]);

  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: 'loading' }));
    daemonCall('mobile.insights.query', { query }).then(
      (result) => { if (live) setState({ status: 'ready', result }); },
      () => { if (live) setState({ status: 'failed', result: null }); },
    );
    return () => { live = false; };
  }, [query]);

  useEffect(() => {
    if (!sender) { setMatches(null); return undefined; }
    let live = true;
    daemonCall('mobile.insights.messages', { query, selection: { senderAddress: sender.address } }).then(
      (list) => { if (live) setMatches(Array.isArray(list) ? list : []); },
      () => { if (live) setMatches([]); },
    );
    return () => { live = false; };
  }, [sender, query]);

  const r = state.result;
  const days = r?.days || [];
  const peak = Math.max(1, ...days.map((d) => d.value || 0));
  const total = r ? (r.totals?.[direction] ?? r.totals?.both ?? 0) : 0;

  if (sender) {
    return (
      <section className="mv-drafts mv-insights" role="dialog" aria-modal="true" aria-label={t('insights.matches')} data-mv-insights-matches>
        <header className="mv-compose__bar">
          <BackButton aria-label={t('insights.closeMatches')} onClick={() => setSender(null)} />
          <h1 className="mv-compose__title" dir="auto">{mask(sender.name || sender.address, 'name')}</h1>
        </header>
        {matches == null && <p className="mv-drafts__empty">{t('insights.querying')}</p>}
        {matches && matches.length === 0 && <p className="mv-drafts__empty">{t('insights.noMatches')}</p>}
        <ul className="mv-drafts__list">
          {(matches || []).map((m) => {
            const copy = m.copies?.[0];
            return (
              <li key={m.key} className="mv-drafts__item">
                <button type="button" className="mv-drafts__open" disabled={!copy} onClick={() => onOpen({ accountId: copy.accountId, folder: copy.mailbox, uid: copy.uid })}>
                  <span className="mv-drafts__subject" dir="auto">{mask(displayText(m.subject, '')) || t('common.noSubject')}</span>
                  {m.eventAt && <span className="mv-drafts__when">{formatEmailDate(Date.parse(m.eventAt))}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    );
  }

  return (
    <section className="mv-drafts mv-insights" role="dialog" aria-modal="true" aria-label={t('insights.title')} data-mv-insights>
      <header className="mv-compose__bar">
        <BackButton aria-label={t('insights.back')} onClick={onClose} />
        <h1 className="mv-compose__title">{t('insights.title')}</h1>
      </header>
      <div className="mv-insights__tools">
        <select aria-label={t('insights.range')} value={range} onChange={(e) => setRange(e.target.value)}>
          <option value="30d">{t('insights.range30')}</option>
          <option value="90d">{t('insights.range90')}</option>
          <option value="12m">{t('insights.rangeYear')}</option>
        </select>
        <select aria-label={t('insights.direction')} value={direction} onChange={(e) => setDirection(e.target.value)}>
          <option value="received">{t('insights.chart.received')}</option>
          <option value="sent">{t('insights.chart.sent')}</option>
          <option value="both">{t('insights.both')}</option>
        </select>
        <label className="mv-vb__check">
          <input type="checkbox" className="custom-checkbox" checked={hideAutomated} onChange={(e) => setHideAutomated(e.target.checked)} />
          {t('insights.hideAutomated')}
        </label>
      </div>
      {state.status === 'failed' && <p className="mv-drafts__empty" role="alert">{t('insights.failed')}</p>}
      {r && (
        <div className="mv-insights__body">
          <p className="mv-insights__total" data-mv-insights-total>{t('insights.total', { count: total })}</p>
          <p className="mv-sheet__note">{t('insights.counts', { received: r.totals?.received ?? 0, sent: r.totals?.sent ?? 0 })}</p>
          <h2 className="mv-vb__label">{t('insights.activity')}</h2>
          {total === 0 ? <p className="mv-sheet__note">{t('insights.chart.noActivity')}</p> : (
            <div className="mv-insights__bars" role="img" aria-label={t('insights.activity')}>
              {days.map((d) => <span key={d.date} title={`${d.date}: ${d.value}`} style={{ height: `${Math.round((d.value / peak) * 100)}%` }} />)}
            </div>
          )}
          <h2 className="mv-vb__label">{t('insights.chart.senderList')}</h2>
          {(r.senders || []).length === 0 && <p className="mv-sheet__note">{t('insights.chart.noSenders')}</p>}
          <ul className="mv-insights__senders">
            {(r.senders || []).slice(0, 50).map((s) => (
              <li key={s.address}>
                <button type="button" className="mv-explorer__group" onClick={() => setSender(s)}>
                  <span className="mv-explorer__name">
                    <span dir="auto">{mask(s.name || s.address, 'name')}</span>
                    {s.name && <span className="mv-explorer__detail" dir="auto">{mask(s.address, 'email')}</span>}
                  </span>
                  <span className="mv-explorer__meta">
                    <span>{s.count}</span>
                    {s.automationEvidence?.length > 0 && <span>{t('insights.chart.automation')}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
