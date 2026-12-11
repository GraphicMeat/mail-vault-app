// Desktop's Explorer (components/ExplorerView.jsx) on the phone: the open folder as a tree to walk
// (engine `mobile.explorer.browse`, explorer.rs): by date (year, month, day), by sender, or by date
// then conversation, ending in the folder's own rows. In place of the message list while the
// header's Explorer switch is on (`emailListView`, desktop's setting of that name); how it groups
// is desktop's `explorerGrouping` and `explorerDateDepth`. Back (the button or the system back)
// climbs one level. Reads again whenever the folder's list reloads.
import React, { useEffect, useReducer, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import MessageRow from './MessageRow.jsx';
import { useRowHold } from './quickActions/useRowHold.jsx';
import { rowHeight } from './prefs.js';
import { daemonCall } from './transport.js';
import { formatEmailDate } from './format.js';
import { useT, getMobileLocale, t as tr } from './i18n.js';
import { BackButton } from './icons.jsx';
import { useMobileStore } from './store.js';
import { useBackLayer } from './backStack.js';
import { useMask } from './privacy.jsx';

const GROUPINGS = [
  ['date', 'explorer.date'],
  ['sender', 'explorer.sender'],
  ['conversation', 'explorer.conversation'],
];

function useListVersion(list) {
  const [, bump] = useReducer((n) => n + 1, 0);
  useEffect(() => (list ? list.subscribe(bump) : undefined), [list]);
  return list ? list.version : 0;
}

function fmt(locale, options, date) {
  try { return new Intl.DateTimeFormat(locale || 'en', options).format(date); } catch { return new Intl.DateTimeFormat('en', options).format(date); }
}

/** A group's name: a date in the page's language, else the engine's label. */
export function groupLabel(g, locale) {
  if (g.kind === 'year') return String(g.year);
  if (g.kind === 'month') return fmt(locale, { month: 'long', year: 'numeric' }, new Date(g.year, g.month - 1, 1, 12));
  if (g.kind === 'day') return fmt(locale, { year: 'numeric', month: 'long', day: 'numeric' }, new Date(g.year, g.month - 1, g.day, 12));
  if (g.kind === 'sender') return g.label || tr('explorer.unknownSender');
  return g.label || tr('common.noSubject');
}

export default function Explorer({ accountId, folder, list, onOpen, onSwipe, wheel = null }) {
  const t = useT();
  const mask = useMask();
  const locale = getMobileLocale();
  const { hold, wheelNode } = useRowHold(wheel);
  const version = useListVersion(list);
  const prefs = useMobileStore((s) => s.prefs);
  const grouping = prefs.explorerGrouping || 'date';
  const dateDepth = prefs.explorerDateDepth || 'month';
  const height = rowHeight(prefs);
  const [path, setPath] = useState([]);
  const [data, setData] = useState(null);

  useEffect(() => { setPath([]); }, [accountId, folder, grouping, dateDepth]);
  useEffect(() => {
    let live = true;
    daemonCall('mobile.explorer.browse', { accountId, folder, grouping, dateDepth, path, tzOffsetMin: new Date().getTimezoneOffset() }).then(
      (reply) => { if (live) setData(reply || { path: [], crumbs: [], groups: [], rows: [] }); },
      () => { if (live) setData((old) => old ?? { path: [], crumbs: [], groups: [], rows: [] }); },
    );
    return () => { live = false; };
  }, [accountId, folder, grouping, dateDepth, path, version]);

  const deep = path.length > 0;
  const up = () => setPath((p) => p.slice(0, -1));
  useBackLayer(deep, up);
  const setGrouping = (value) => useMobileStore.getState().setPrefs({ explorerGrouping: value });
  const setDepth = (value) => useMobileStore.getState().setPrefs({ explorerDateDepth: value });

  const crumbs = data?.crumbs || [];
  const rows = (data?.rows || []).filter((r) => !list?.isHidden || !list.isHidden(list.keyFor(accountId, r.uid)));
  const groups = data?.groups || [];
  const here = crumbs.length ? groupLabel(crumbs[crumbs.length - 1], locale) : t('explorer.allMessages');
  const masked = (g, text) => (g.kind === 'sender' ? mask(text, 'name') : g.kind === 'conversation' ? mask(text) : text);

  return (
    <div className="mv-list-wrap mv-explorer" data-mv-explorer>
      <div className="mv-explorer__bar">
        {deep && <BackButton aria-label={t('explorer.back')} onClick={up} data-mv-explorer-up />}
        <nav aria-label={t('explorer.path')} className="mv-explorer__path">
          <span dir="auto">{crumbs.length ? masked(crumbs[crumbs.length - 1], here) : here}</span>
        </nav>
        {!deep && (
          <label className="mv-explorer__pick">
            <span className="sr-only">{t('explorer.browseBy')}</span>
            <select aria-label={t('explorer.browseBy')} value={grouping} onChange={(e) => setGrouping(e.target.value)}>
              {GROUPINGS.map(([v, k]) => <option key={v} value={v}>{t(k)}</option>)}
            </select>
          </label>
        )}
        {!deep && grouping !== 'sender' && (
          <label className="mv-explorer__pick">
            <span className="sr-only">{t('explorer.dateDepth')}</span>
            <select aria-label={t('explorer.dateDepth')} value={dateDepth} onChange={(e) => setDepth(e.target.value)}>
              <option value="month">{t('explorer.month')}</option>
              <option value="day">{t('explorer.day')}</option>
            </select>
          </label>
        )}
      </div>
      <div className="mv-list">
        {data && groups.length > 0 && (
          <ul className="mv-explorer__groups">
            {groups.map((g) => {
              const name = groupLabel(g, locale);
              return (
                <li key={g.id}>
                  <button type="button" className={`mv-explorer__group${g.unread > 0 ? ' mv-explorer__group--unread' : ''}`}
                    aria-label={t('explorer.openGroup', { name: masked(g, name) })} onClick={() => setPath((p) => [...p, g.id])}>
                    <span className="mv-explorer__name">
                      <span dir="auto">{masked(g, name)}</span>
                      {g.detail && <span className="mv-explorer__detail" dir="auto">{mask(g.detail, 'email')}</span>}
                    </span>
                    <span className="mv-explorer__meta">
                      {g.unread > 0 && <span className="mv-explorer__unread">{t('explorer.unreadCount', { count: g.unread })}</span>}
                      <span>{t('common.messageCount', { count: g.count })}</span>
                      {g.lastMs != null && g.kind === 'sender' && <span>{formatEmailDate(g.lastMs, undefined, prefs)}</span>}
                    </span>
                    <ChevronRight size={18} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {data && groups.length === 0 && rows.length > 0 && (
          <div className="mv-list__inner" style={{ height: `${rows.length * height}px` }}>
            {rows.map((r, i) => (
              <MessageRow key={r.uid} index={i} start={i * height} row={r} onOpen={onOpen} onSwipe={onSwipe} onHold={hold} />
            ))}
          </div>
        )}
        {data && groups.length === 0 && rows.length === 0 && <p className="mv-list__empty">{t('explorer.empty')}</p>}
        {!data && <p className="mv-list__empty">{t('explorer.loading')}</p>}
      </div>
      {wheelNode}
    </div>
  );
}
