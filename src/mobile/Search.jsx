// The search screen: a full-screen layer over the list (opened from the list header, closed by
// Back). Results come from the engine, never computed here: `mobile.search.local` answers from the
// on-device index in pages (a cursor; more rows load as the list nears its end), and
// `mobile.search.server` asks the account's server once for the newest 50 matches, for what the
// device has not synced. Typing waits SEARCH_DEBOUNCE_MS after the last key before it asks.
//
// Scope: "This folder" searches the open folder, "All accounts" every account. A server search
// needs one account and folder, so it is offered only in "This folder" (in "All accounts" it
// would ask one folder of one account and read as if it asked them all). It is offered under the
// local results, and runs by itself once a query has settled (SERVER_AUTO_DELAY_MS after the
// device answered) with nothing found on the device (or no index), so typing does not send a
// server search per pause. The results load page by page while they scroll, up to AUTO_ROWS
// rows; past that, each further page is a tap (Show more results), so the list stays bounded.
// Recent searches (last 8) are page storage on this device (store.js), shown while the field is
// empty. Desktop's `tag:Name` terms (local labels) narrow the device's results, and alone list
// every message with those labels (engine `tags.rs`); the server is not offered for them.
// Filters (the funnel beside the scope chips) are desktop's Search Filters panel, the same fields
// (components/SearchFilterFieldsView.jsx) in a sheet: From, a date range, Has attachments and
// Starred. They go to the engine with the words (`mobile.search.local`, core's search filters),
// search on their own with the field empty, and keep the server search away (it cannot take them).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { daemonCall } from './transport.js';
import { useMobileStore } from './store.js';
import { ALL_INBOXES } from './folders.js';
import MessageRow from './MessageRow.jsx';
import { useRowHold } from './quickActions/useRowHold.jsx';
import { rowHeight } from './prefs.js';
import { errorKey } from './errors.js';
import { useT } from './i18n.js';
import { useKeyboardViewport } from './keyboardViewport.js';
import { parseSearchQuery } from '../utils/searchQuery.js';
import SaveSearchView from './SaveSearchView.jsx';
import { Button } from '../components/ui/Button.jsx';
import { SearchFilterFieldsView } from '../components/SearchFilterFieldsView.jsx';
import { SettingsViewProvider } from '../components/settings/views/viewContext';
import { SlidersHorizontal } from 'lucide-react';
import Sheet from './Sheet.jsx';
import { useBackLayer } from './backStack.js';
import { SearchIcon } from './icons.jsx';

/** Quiet time after the last keystroke before the search runs. */
export const SEARCH_DEBOUNCE_MS = 250;
/** How close (px) to the end of the results the next page is asked for. */
const NEAR_END = 400;
/** How long a query must stay unchanged after the device's empty answer before the server is
 *  asked without a tap. */
export const SERVER_AUTO_DELAY_MS = 1000;
/** Rows loaded by scrolling; more only by a tap. */
export const AUTO_ROWS = 300;

/** Desktop's Search Filters, all off. */
const NO_FILTERS = Object.freeze({ sender: '', dateFrom: null, dateTo: null, hasAttachments: false, starred: false });
/** A `YYYY-MM-DD` day as unix seconds: its first second, or with `end` its last (desktop's toEpochSeconds). */
const daySeconds = (day, end = false) => {
  if (!day) return null;
  const ms = Date.parse(`${day}T${end ? '23:59:59' : '00:00:00'}`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};
/** The filters that are on, as `mobile.search.local` takes them (none: an empty object). */
function filterParams(f) {
  const out = {};
  if (f.sender.trim()) out.sender = f.sender.trim();
  if (f.starred) out.starred = true;
  if (f.hasAttachments) out.hasAttachments = true;
  const from = daySeconds(f.dateFrom);
  const to = daySeconds(f.dateTo, true);
  if (from != null) out.dateFrom = from;
  if (to != null) out.dateTo = to;
  return out;
}

const keyOf = (r) => `${r.accountId}/${r.folder}/${r.uid}`;

export default function Search({ onOpen, onSwipe: swipeAction, onClose, initialQuery = '', wheel = null }) {
  const t = useT();
  const accountId = useMobileStore((s) => s.activeAccountId);
  // All Inboxes is no one folder: search opens on All accounts there, without "This folder".
  const folder = useMobileStore((s) => (s.activeFolder === ALL_INBOXES ? null : s.activeFolder));
  const recent = useMobileStore((s) => s.recentSearches);
  const height = useMobileStore((s) => rowHeight(s.prefs));

  const [query, setQuery] = useState(initialQuery);
  const [scope, setScope] = useState(folder ? 'folder' : 'all'); // 'folder' | 'all'
  // The device search: idle (no query) | loading | more (a later page loading) | done | failed
  const [local, setLocal] = useState({ state: 'idle', rows: [], cursor: null, code: null });
  // The server search: idle | loading | done | failed
  const [server, setServer] = useState({ state: 'idle', rows: [], code: null });
  const [filters, setFilters] = useState(NO_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const closeFilters = useCallback(() => setFiltersOpen(false), []);
  useBackLayer(filtersOpen, closeFilters);
  const fp = useMemo(() => filterParams(filters), [filters]);
  const filtered = Object.keys(fp).length > 0;
  const layer = useRef(null);
  const scroller = useRef(null);
  // The results end above the keyboard, not under it (keyboardViewport.js).
  useKeyboardViewport(layer, scroller);
  const gen = useRef(0); // bumps with every new query or scope: older replies are dropped
  const timer = useRef(null);
  const busyMore = useRef(false);

  const text = query.trim();

  const run = useCallback((q, sc) => {
    const mine = ++gen.current;
    busyMore.current = false;
    setServer({ state: 'idle', rows: [], code: null });
    if (!q && !filtered) {
      setLocal({ state: 'idle', rows: [], cursor: null, code: null });
      return;
    }
    setLocal({ state: 'loading', rows: [], cursor: null, code: null });
    daemonCall('mobile.search.local', {
      query: q,
      ...(sc === 'folder' ? { accountId, folder } : {}),
      ...fp,
    }).then(
      (reply) => {
        if (gen.current !== mine) return;
        setLocal({ state: 'done', rows: reply?.rows ?? [], cursor: reply?.cursor ?? null, code: null });
      },
      (err) => {
        if (gen.current !== mine) return;
        setLocal({ state: 'failed', rows: [], cursor: null, code: err?.code ?? null });
      },
    );
  }, [accountId, folder, fp, filtered]);

  // Typing and the scope chips restart the search after a quiet moment.
  useEffect(() => {
    clearTimeout(timer.current);
    if (!text && !filtered) {
      run('', scope);
      return undefined;
    }
    timer.current = setTimeout(() => run(text, scope), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer.current);
  }, [text, scope, run]);

  const loadMore = useCallback((tapped = false) => {
    if (busyMore.current || local.state !== 'done' || local.cursor == null) return;
    if (!tapped && local.rows.length >= AUTO_ROWS) return;
    busyMore.current = true;
    const mine = gen.current;
    setLocal((l) => ({ ...l, state: 'more' }));
    daemonCall('mobile.search.local', {
      query: text,
      cursor: local.cursor,
      ...(scope === 'folder' ? { accountId, folder } : {}),
      ...fp,
    }).then(
      (reply) => {
        if (gen.current !== mine) return;
        busyMore.current = false;
        setLocal((l) => ({ state: 'done', rows: [...l.rows, ...(reply?.rows ?? [])], cursor: reply?.cursor ?? null, code: null }));
      },
      (err) => {
        if (gen.current !== mine) return;
        busyMore.current = false;
        setLocal((l) => ({ ...l, state: 'failed', code: err?.code ?? null }));
      },
    );
  }, [local.state, local.cursor, local.rows.length, text, scope, accountId, folder, fp]);

  // A page that left room (rows the join-back dropped, a tall screen) asks for the next one.
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END) loadMore();
  }, [local.rows.length, local.state, loadMore]);

  const onScroll = useCallback((e) => {
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END) loadMore();
  }, [loadMore]);

  const searchServer = useCallback(() => {
    if (!accountId || !folder || !text) return;
    const mine = gen.current;
    setServer({ state: 'loading', rows: [], code: null });
    daemonCall('mobile.search.server', { accountId, folder, query: text }).then(
      (reply) => {
        if (gen.current === mine) setServer({ state: 'done', rows: reply?.rows ?? [], code: null });
      },
      (err) => {
        if (gen.current === mine) setServer({ state: 'failed', rows: [], code: err?.code ?? null });
      },
    );
  }, [accountId, folder, text]);

  // A local label (`tag:Name`, desktop's term; the engine narrows by it) lives on this phone only:
  // no server can search by it.
  const canServer = Boolean(accountId && folder) && scope === 'folder' && !filtered && Boolean(text) && parseSearchQuery(text).tags.length === 0;
  // Nothing on the device (or no index to ask): the server is asked without a tap, once the query
  // has settled. A new keystroke or scope clears the wait (and the reply would be dropped anyway).
  const localEmpty = (local.state === 'done' && local.rows.length === 0 && local.cursor == null)
    || (local.state === 'failed' && local.code === 'SEARCH_UNAVAILABLE');
  useEffect(() => {
    if (!canServer || !localEmpty || server.state !== 'idle') return undefined;
    const wait = setTimeout(searchServer, SERVER_AUTO_DELAY_MS);
    return () => clearTimeout(wait);
  }, [canServer, localEmpty, server.state, searchServer]);

  const open = useCallback((row) => {
    if (text) useMobileStore.getState().addRecentSearch(text);
    onOpen(row);
  }, [text, onOpen]);

  // A swipe runs through the app's own swipe handling (the delete question, the folder picker
  // for a move); the row changes here only once the action really runs.
  const appliedTo = useCallback((row) => {
    const same = (r) => keyOf(r) === keyOf(row);
    return (done) => {
      const change = (rows) => {
        if (done === 'delete' || done === 'move') return rows.filter((r) => !same(r));
        const patch = done === 'seen' || done === 'unseen' ? { seen: done === 'seen' }
          : done === 'flag' || done === 'unflag' ? { flagged: done === 'flag' } : null;
        return patch ? rows.map((r) => (same(r) ? { ...r, ...patch } : r)) : rows;
      };
      setLocal((l) => ({ ...l, rows: change(l.rows) }));
      setServer((s) => ({ ...s, rows: change(s.rows) }));
    };
  }, []);
  const onSwipe = useCallback((kind, row) => {
    const applied = appliedTo(row);
    if (swipeAction) {
      swipeAction(kind, row, applied);
    } else if (kind !== 'move') {
      useMobileStore.getState().act(kind, { accountId: row.accountId, folder: row.folder, uids: [row.uid] });
      applied(kind);
    }
  }, [swipeAction, appliedTo]);
  // The row wheel acts through the same paths, and the result changes here once the action runs.
  const wheelHere = useMemo(() => (wheel ? {
    ...wheel,
    onAction: onSwipe,
    onMove: (row, target) => { wheel.onMove?.(row, target); appliedTo(row)('move'); },
  } : null), [wheel, onSwipe, appliedTo]);

  const { hold, wheelNode } = useRowHold(wheelHere);

  const onSubmit = (e) => {
    e.preventDefault();
    if (!text && !filtered) return;
    if (text) useMobileStore.getState().addRecentSearch(text);
    clearTimeout(timer.current);
    run(text, scope);
    e.currentTarget.querySelector('input')?.blur();
  };

  const seen = new Set(local.rows.map(keyOf));
  const serverRows = server.rows.filter((r) => !seen.has(keyOf(r)));
  const shown = [...local.rows, ...serverRows];
  const busy = local.state === 'loading';
  // Words, or a filter on its own: either one asks the device.
  const asked = Boolean(text) || filtered;

  const rowsView = shown.map((row, i) => (
    <div key={keyOf(row)} className="mv-search__item" style={{ height: `${height}px` }}>
      <MessageRow row={row} index={i} onOpen={open} onSwipe={onSwipe} onHold={hold} />
    </div>
  ));
  const firstServer = local.rows.length;

  return (
    <section ref={layer} className="mv-kb-layer mv-search" role="dialog" aria-modal="true" aria-label={t('mobile.search.title')}>
      <header className="mv-search__bar">
        <form className="mv-search__form" role="search" onSubmit={onSubmit}>
          <span className="mv-search__glass"><SearchIcon /></span>
          <input
            className="mv-search__input"
            type="search"
            enterKeyHint="search"
            autoFocus
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            dir="auto"
            value={query}
            placeholder={t('mobile.search.placeholder')}
            aria-label={t('mobile.search.placeholder')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </form>
        <Button variant="link" size="touch" className="flex-none font-semibold" onClick={onClose}>{t('common.cancel')}</Button>
      </header>
      <div className="mv-search__scopes" role="group" aria-label={t('mobile.search.scope')}>
        {folder && (
          <button type="button" aria-pressed={scope === 'folder'} onClick={() => setScope('folder')} className="mv-search__chip">
            <span className="mv-search__chip-face">{t('mobile.search.thisFolder')}</span>
          </button>
        )}
        <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')} className="mv-search__chip">
          <span className="mv-search__chip-face">{t('mobile.search.allAccounts')}</span>
        </button>
        <Button variant="ghost" size="touch" icon className="mv-search__filters" data-mv-search-filters aria-pressed={filtered}
          aria-label={t('search.searchFilters')} onClick={() => setFiltersOpen(true)}>
          <SlidersHorizontal size={20} aria-hidden="true" />
        </Button>
      </div>
      {text && <SaveSearchView key={text} query={text} />}
      <div ref={scroller} className="mv-search__results" data-mv-search-results onScroll={onScroll}>
        {!asked && (
          recent.length > 0 && (
            <div className="mv-search__recent">
              <div className="mv-search__recent-head">
                <h2 className="mv-search__heading">{t('mobile.search.recent')}</h2>
                <Button variant="link" size="touch" onClick={() => useMobileStore.getState().clearRecentSearches()}>
                  {t('common.clear')}
                </Button>
              </div>
              <ul className="mv-search__recent-list">
                {recent.map((q) => (
                  <li key={q}>
                    <button type="button" className="mv-search__recent-item" dir="auto" onClick={() => setQuery(q)}>{q}</button>
                  </li>
                ))}
              </ul>
            </div>
          )
        )}
        {asked && busy && <p className="mv-search__note" role="status">{t('mobile.search.searching')}</p>}
        {asked && local.state === 'failed' && (
          <p className="mv-search__note" role="alert">{t(errorKey(local.code))}</p>
        )}
        {asked && shown.length > 0 && (
          <div className="mv-search__list">
            {rowsView.slice(0, firstServer)}
            {local.state === 'more' && <p className="mv-search__note" role="status">{t('mobile.search.searching')}</p>}
            {local.state === 'done' && local.cursor != null && local.rows.length >= AUTO_ROWS && (
              <Button variant="secondary" size="touch" data-mv-search-more onClick={() => loadMore(true)}>
                {t('mobile.search.more')}
              </Button>
            )}
            {firstServer < rowsView.length && (
              <>
                <h2 className="mv-search__heading mv-search__heading--server">{t('mobile.search.fromServer')}</h2>
                {rowsView.slice(firstServer)}
              </>
            )}
          </div>
        )}
        {asked && local.state === 'done' && local.cursor == null && shown.length === 0 && (server.state === 'done' || !canServer) && (
          <p className="mv-search__note">{t('mobile.search.none')}</p>
        )}
        {asked && canServer && local.state !== 'idle' && !busy && (
          <div className="mv-search__server">
            {server.state === 'loading' ? (
              <p className="mv-search__note" role="status">{t('mobile.search.serverBusy')}</p>
            ) : (
              <>
                {server.state === 'failed' && <p className="mv-search__note" role="alert">{t(errorKey(server.code))}</p>}
                {server.state === 'done' && serverRows.length === 0 && local.rows.length > 0 && (
                  <p className="mv-search__note">{t('mobile.search.serverNone')}</p>
                )}
                {server.state !== 'done' && (
                  <Button variant="secondary" size="touch" data-mv-search-server onClick={searchServer}>
                    {t('mobile.search.server')}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {filtersOpen && (
        <Sheet kind="sheet" label={t('search.searchFilters')} onClose={closeFilters}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{t('search.searchFilters')}</h2>
          <div className="mv-search__filter-fields" data-mv-search-filter-fields>
            <SettingsViewProvider t={t}>
              <SearchFilterFieldsView
                filters={filters}
                onFilterChange={(key, value) => setFilters((f) => ({ ...f, [key]: value }))}
                onSetFilters={(patch) => setFilters((f) => ({ ...f, ...Object.fromEntries(Object.entries(patch).filter(([k]) => k in NO_FILTERS)) }))}
              />
            </SettingsViewProvider>
          </div>
          <Button variant="primary" size="touch" className="mv-search__filters-done" onClick={closeFilters}>{t('common.done')}</Button>
        </Sheet>
      )}
      {wheelNode}
    </section>
  );
}
