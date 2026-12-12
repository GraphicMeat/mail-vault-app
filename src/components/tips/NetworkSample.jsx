// Lesson 25's live sample (src/data/tips.js `sample: 'network'`): the person's own network map.
// The connections MailVault made in the last 7 days, read once from the daemon's log (`net.activity`
// and `net.geo`, the reads Settings > Network Activity makes; the owner's exception: a sample that
// reads), drawn by the page's own map (NetworkMap). A country narrows the hosts, as does a purpose;
// a host shows its newest connections in the page's words and formats (when, port, what for,
// bytes sent and received, how it ended). Nothing is written: not
// the retention, not the page's own query (netActivityStore is left alone, so an open Settings page
// keeps its rows). With no history yet the map is empty and says so. A preview (`readOnly`) reads
// nothing and is inert.
import React, { useEffect, useMemo, useState } from 'react';
import { useT } from '../../i18n/index.js';
import { daemonCall } from '../../services/daemonClient';
import { RANGES } from '../../utils/netActivity';
import { NetworkMap, countryName } from '../settings/NetworkMap';
import { purposeLabel, resultFailed, resultLabel } from '../settings/views/NetworkActivityView';
import { useViewEnv } from '../settings/views/viewContext';

// The history the sample reads: the last week, the page's default retention.
const SINCE_MS = RANGES.week;
// A host's connections the details show, newest first.
const DETAILS = 6;
const SELECT = 'px-2 py-1 text-xs rounded border border-mail-border bg-mail-bg text-mail-text';

/** Reads the person's connections once: `{ events, places }`, `failed` when the daemon could not say. */
function useHistory(readOnly) {
  const [history, setHistory] = useState(null);
  useEffect(() => {
    if (readOnly) return undefined;
    let live = true;
    const params = { sinceMs: Date.now() - SINCE_MS };
    Promise.all([daemonCall('net.activity', params), daemonCall('net.geo', params)]).then(
      ([activity, geo]) => { if (live) setHistory({ events: activity?.events || [], places: geo?.countries || [] }); },
      () => { if (live) setHistory({ events: [], places: [], failed: true }); },
    );
    return () => { live = false; };
  }, [readOnly]);
  return history;
}

const CELL = 'py-1 px-2 text-left align-top whitespace-nowrap';

/**
 * A host's newest connections, in the page's words and formats: when, port, what for, bytes sent
 * and received, and how it ended. The host heads them (the page's table repeats it on every row).
 */
function HostDetails({ host, events }) {
  const t = useT();
  const { formatTime, formatDateTime, formatBytes } = useViewEnv();
  const today = new Date().toDateString();
  return (
    <div data-testid="lesson-net-details" className="rounded-lg border border-mail-border overflow-hidden">
      <p className="m-0 px-2 py-1.5 border-b border-mail-border bg-mail-bg text-xs font-mono font-semibold text-mail-text">{host}</p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead><tr className="border-b border-mail-border text-mail-text-muted">
            <th className={`${CELL} font-medium`}>{t('netActivity.time')}</th>
            <th className={`${CELL} font-medium`}>{t('netActivity.port')}</th>
            <th className={`${CELL} font-medium`}>{t('netActivity.purpose')}</th>
            <th className={`${CELL} font-medium text-right`}>{t('netActivity.sent')}</th>
            <th className={`${CELL} font-medium text-right`}>{t('netActivity.received')}</th>
            <th className={`${CELL} font-medium`}>{t('netActivity.resultColumn')}</th>
          </tr></thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id} data-testid="lesson-net-connection" className="border-b border-mail-border last:border-0 text-mail-text">
                <td className={`${CELL} tabular-nums text-mail-text-muted`}>
                  {new Date(e.atMs).toDateString() === today ? formatTime(e.atMs) : formatDateTime(e.atMs)}
                </td>
                <td className={`${CELL} tabular-nums`} data-testid="net-port">{e.port}</td>
                <td className={CELL}>{purposeLabel(t, e.purpose)}</td>
                <td className={`${CELL} tabular-nums text-right`}>{formatBytes(e.bytesUp)}</td>
                <td className={`${CELL} tabular-nums text-right`}>{formatBytes(e.bytesDown)}</td>
                <td className={`${CELL} max-w-[12rem] truncate ${resultFailed(e.result) ? 'text-mail-danger' : ''}`} title={e.result}>{resultLabel(t, e.result)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function NetworkSample({ readOnly = false }) {
  const t = useT();
  const { locale } = useViewEnv();
  const history = useHistory(readOnly);
  const [country, setCountry] = useState('');
  const [purpose, setPurpose] = useState('');
  const [host, setHost] = useState(null);
  const events = useMemo(() => (history?.events || []).map((event, index) => ({ ...event, id: index + 1 })), [history]);
  const purposes = useMemo(() => [...new Set(events.map((event) => event.purpose).filter(Boolean))], [events]);
  const shown = events.filter((event) => (!country || event.country === country) && (!purpose || event.purpose === purpose));
  // Each host once, in the order its newest connection arrived, with how many it made.
  const hosts = useMemo(() => {
    const byHost = new Map();
    for (const event of shown) {
      const entry = byHost.get(event.host) || { host: event.host, purpose: event.purpose, count: 0 };
      entry.count += 1;
      byHost.set(event.host, entry);
    }
    return [...byHost.values()];
  }, [shown]);
  const picked = host && hosts.some((entry) => entry.host === host) ? host : null;
  const details = picked ? shown.filter((event) => event.host === picked).slice(0, DETAILS) : [];
  const empty = history && !history.failed && !events.length && !history.places.length;
  const pickCountry = (code) => { setCountry(code); setHost(null); };
  return (
    <div data-testid="lesson-network" className="mb-3 rounded-xl border border-mail-border bg-mail-surface p-3.5" inert={readOnly ? '' : undefined}>
      <p className="mb-2 text-[13px] font-semibold">{t('tips.t25.sampleIntro')}</p>
      {empty && <p data-testid="lesson-net-empty" className="mb-2 text-[13px] text-mail-text-muted">{t('tips.t25.noHistory')}</p>}
      {history?.failed && <p role="alert" className="mb-2 text-[13px] text-mail-danger">{t('netActivity.loadFailed')}</p>}
      <NetworkMap places={history?.places || []} selected={country} onSelect={pickCountry} />
      {events.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <select data-testid="lesson-net-purpose" aria-label={t('netActivity.purpose')} value={purpose} className={SELECT}
              onChange={(event) => { setPurpose(event.target.value); setHost(null); }}>
              <option value="">{t('netActivity.allPurposes')}</option>
              {purposes.map((value) => <option key={value} value={value}>{purposeLabel(t, value)}</option>)}
            </select>
            {country && (
              <span className="inline-flex items-center gap-1 text-xs text-mail-text">
                {t('netActivity.map.filtered', { country: country === 'local' ? t('netActivity.map.localNetwork') : countryName(country, locale) })}
                <button type="button" onClick={() => pickCountry('')}
                  className="px-1.5 rounded text-mail-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent">
                  {t('netActivity.map.clear')}
                </button>
              </span>
            )}
          </div>
          <p className="mb-1 text-xs font-semibold text-mail-text">{t('tips.t25.hosts')}</p>
          <ul className="m-0 mb-2 p-0 list-none flex flex-wrap gap-1.5" aria-label={t('tips.t25.hosts')}>
            {hosts.map((entry) => (
              <li key={entry.host}>
                <button type="button" data-testid="lesson-net-host" data-host={entry.host} aria-pressed={picked === entry.host}
                  onClick={() => setHost(picked === entry.host ? null : entry.host)}
                  className={`inline-flex items-baseline gap-1.5 rounded-md border px-2 py-0.5 text-xs text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent
                    ${picked === entry.host ? 'border-mail-accent bg-mail-accent-tint text-mail-text' : 'border-mail-border bg-mail-bg text-mail-text hover:border-mail-border-strong'}`}>
                  <span className="font-mono">{entry.host}</span>
                  <span className="text-mail-text-muted">{purposeLabel(t, entry.purpose)} · {entry.count}</span>
                </button>
              </li>
            ))}
          </ul>
          {picked ? <HostDetails host={picked} events={details} /> : (
            <p className="m-0 text-xs text-mail-text-muted">{t('tips.t25.pickHost')}</p>
          )}
        </>
      )}
    </div>
  );
}
