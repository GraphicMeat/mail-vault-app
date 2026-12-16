// A saved view's mail (desktop's views, opened from the folder drawer as desktop's sidebar opens
// them): a full-screen layer with the view's name, the note that a view on the phone finds only
// the mail the phone keeps offline, and the rows `mobile.views.evaluate` finds (engine
// `views.rs`), newest first across accounts, page by page while they scroll. A row opens the
// message as a search result does (App.jsx); a swipe runs through the app's swipe handling and
// changes the row here once it really ran, as in Search.jsx. The view's Presentation is desktop's:
// headings by sender or month (`def.group`) and the month timeline (`def.showTimeline`), a strip
// of the loaded months that scrolls to each (viewSections.js).
// Its header is the inbox's (ListHeader.jsx): the menu opens the drawer over it (a folder picked
// there leaves the view, App.jsx), then its name and how many it found, Select and Search. Select
// ticks the view's rows (each where it lives, so across accounts as in All Inboxes); the selection
// bar acts on them and the view reads its mail again once selecting ends. Back (the system's, the
// edge swipe) still closes it.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { daemonCall } from './transport.js';
import { useMobileStore } from './store.js';
import MessageRow from './MessageRow.jsx';
import { useRowHold } from './quickActions/useRowHold.jsx';
import { rowHeight } from './prefs.js';
import { useT } from './i18n.js';
import ListHeader from './ListHeader.jsx';
import SelectionHeader from './selection/SelectionHeader.jsx';
import { useSelection } from './selection/selectionStore.js';
import { viewLabel } from '../utils/viewLabel.js';
import { viewMonths, viewSections } from './viewSections.js';
import { Button } from '../components/ui/Button.jsx';

/** Pixels from the end at which the next page loads. */
const NEAR_END = 600;

const keyOf = (r) => `${r.accountId}|${r.folder}|${r.uid}`;

export default function ViewResults({ view, onOpen, onSwipe: swipeAction, onMenu, onSearch, wheel = null }) {
  const t = useT();
  const height = useMobileStore((s) => rowHeight(s.prefs));
  // `state`: loading | more | done | failed | unavailable.
  const [list, setList] = useState({ state: 'loading', rows: [], cursor: null });
  const busy = useRef(false);
  const scroller = useRef(null);
  const gen = useRef(0);

  const fetchPage = useCallback((cursor) => {
    const mine = gen.current;
    busy.current = true;
    return daemonCall('mobile.views.evaluate', { viewId: view.id, ...(cursor != null ? { cursor } : {}) }).then(
      (reply) => {
        if (gen.current !== mine) return;
        busy.current = false;
        if (reply?.available === false) {
          setList({ state: 'unavailable', rows: [], cursor: null });
          return;
        }
        setList((l) => ({ state: 'done', rows: cursor != null ? [...l.rows, ...(reply?.rows ?? [])] : reply?.rows ?? [], cursor: reply?.cursor ?? null }));
      },
      () => {
        if (gen.current !== mine) return;
        busy.current = false;
        setList((l) => ({ ...l, state: 'failed' }));
      },
    );
  }, [view.id]);

  useEffect(() => {
    gen.current += 1;
    setList({ state: 'loading', rows: [], cursor: null });
    fetchPage(null);
  }, [fetchPage]);

  // Selecting: the bar's actions run through the store, not this list. A delete or a move is held
  // for its undo toast (store `undo`): the ticked rows leave this list at once and come back only if
  // Undo takes it back (store `undone`), when the view reads its mail again. A mark (read, star) is
  // sent at once: the view reads its mail again a moment after selecting ends, once it has landed.
  const selecting = useSelection((s) => s.active);
  const ticked = useRef(new Set());
  const items = useSelection((s) => s.items);
  if (selecting) ticked.current = new Set([...items.values()].map(({ row }) => keyOf(row)));
  const wasSelecting = useRef(false);
  const held = useRef(null); // the id of the held delete or move that took rows out of this list
  const reread = useCallback(() => {
    gen.current += 1;
    setList((l) => ({ ...l, state: l.rows.length ? 'more' : 'loading' }));
    fetchPage(null); // the first page again: it replaces the rows
  }, [fetchPage]);
  useEffect(() => {
    if (wasSelecting.current && !selecting) {
      const undo = useMobileStore.getState().undo;
      const gone = ticked.current;
      if (undo && (undo.kind === 'delete' || undo.kind === 'move' || undo.kind === 'spam') && gone.size) {
        held.current = undo.id;
        setList((l) => ({ ...l, rows: l.rows.filter((r) => !gone.has(keyOf(r))) }));
      } else {
        const timer = setTimeout(reread, 800);
        wasSelecting.current = selecting;
        return () => clearTimeout(timer);
      }
    }
    wasSelecting.current = selecting;
    return undefined;
  }, [selecting, reread]);
  useEffect(() => useMobileStore.subscribe((s, prev) => {
    if (held.current == null || prev.undo?.id !== held.current || s.undo) return;
    const id = held.current;
    held.current = null;
    if (s.undone === id) reread();
  }), [reread]);
  const beginSelect = useCallback(() => useSelection.getState().begin([]), []);
  const entries = useCallback(() => {
    const store = useMobileStore.getState();
    return list.rows.map((row) => ({ row, place: store.placeOf(row) }));
  }, [list.rows]);

  const loadMore = useCallback(() => {
    if (busy.current || list.state !== 'done' || list.cursor == null) return;
    setList((l) => ({ ...l, state: 'more' }));
    fetchPage(list.cursor);
  }, [list.state, list.cursor, fetchPage]);

  // A failed read is asked again: the next page where the list stopped, or the first.
  const retry = useCallback(() => {
    if (busy.current) return;
    const next = list.rows.length ? list.cursor : null;
    setList((l) => ({ ...l, state: l.rows.length ? 'more' : 'loading' }));
    fetchPage(next);
  }, [list.rows.length, list.cursor, fetchPage]);

  // A page that left room (rows the join-back dropped, a tall screen) asks for the next one.
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END) loadMore();
  }, [list.rows.length, list.state, loadMore]);

  const onScroll = useCallback((e) => {
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END) loadMore();
  }, [loadMore]);

  const appliedTo = useCallback((row) => {
    const same = (r) => keyOf(r) === keyOf(row);
    return (done) => setList((l) => {
      if (done === 'delete' || done === 'move') return { ...l, rows: l.rows.filter((r) => !same(r)) };
      const patch = done === 'seen' || done === 'unseen' ? { seen: done === 'seen' }
        : done === 'flag' || done === 'unflag' ? { flagged: done === 'flag' } : null;
      return patch ? { ...l, rows: l.rows.map((r) => (same(r) ? { ...r, ...patch } : r)) } : l;
    });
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
  // The row wheel acts through the same paths, and the row changes here once the action runs.
  const wheelHere = useMemo(() => (wheel ? {
    ...wheel,
    onAction: onSwipe,
    onMove: (row, target) => { wheel.onMove?.(row, target); appliedTo(row)('move'); },
  } : null), [wheel, onSwipe, appliedTo]);
  const { hold, wheelNode } = useRowHold(wheelHere);

  // Desktop's Presentation: sections by sender or month, and the month timeline (viewSections.js).
  const group = view.def?.group || null;
  const timeline = !!view.def?.showTimeline;
  const sections = useMemo(() => viewSections(list.rows, group), [list.rows, group]);
  const months = useMemo(() => (timeline ? viewMonths(list.rows) : []), [list.rows, timeline]);
  // Each row's place in the list as drawn, and the first row drawn of each month (the timeline's mark).
  const { order, monthStarts } = useMemo(() => {
    const at = new Map();
    const starts = new Map();
    const seen = new Set();
    sections.flatMap((x) => x.rows).forEach((row, i) => {
      at.set(keyOf(row), i);
      if (!Number.isFinite(row.dateMs)) return;
      const d = new Date(row.dateMs);
      const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (!seen.has(month)) { seen.add(month); starts.set(keyOf(row), month); }
    });
    return { order: at, monthStarts: starts };
  }, [sections]);
  const monthRows = useRef({});

  const name = viewLabel(view, t);
  return (
    <section className="mv-drafts mv-view" role="dialog" aria-modal="true" aria-label={name} data-mv-view={view.id}>
      {selecting ? <SelectionHeader entries={entries} loaded={list.rows.length} /> : (
        <ListHeader
          title={name}
          count={list.state === 'done' && list.cursor == null ? list.rows.length : null}
          onMenu={onMenu}
          onSelect={list.rows.length > 0 ? beginSelect : null}
          onSearch={onSearch}
        />
      )}
      <p className="mv-search__note mv-view__note" data-mv-view-note>{t('mobile.views.offlineNote')}</p>
      {timeline && months.length > 0 && (
        <nav className="mv-view__timeline" aria-label={t('views.showTimeline')} data-mv-view-timeline>
          {months.map((m) => (
            <button key={m.key} type="button" className="mv-view__month" onClick={() => monthRows.current[m.key]?.scrollIntoView({ block: 'start' })}>
              {m.label}
            </button>
          ))}
        </nav>
      )}
      <div ref={scroller} className="mv-search__results" data-mv-view-results onScroll={onScroll}>
        {list.state === 'loading' && <p className="mv-search__note" role="status">{t('views.preview.running')}</p>}
        {list.state === 'unavailable' && <p className="mv-search__note" role="alert">{t('views.unavailable.unavailable')}</p>}
        {list.state === 'failed' && (
          <p className="mv-search__note" role="alert">
            {t('views.unavailable.error')}{' '}
            <Button variant="link" size="touch" onClick={retry}>{t('common.retry')}</Button>
          </p>
        )}
        {list.state !== 'loading' && list.state !== 'unavailable' && list.rows.length === 0 && list.state !== 'failed' && (
          <p className="mv-search__note">{t('views.preview.empty')}</p>
        )}
        {list.rows.length > 0 && (
          <div className="mv-search__list">
            {sections.map((section) => (
              <React.Fragment key={section.key}>
                {section.label !== null && (
                  <h2 className="mv-view__section" data-mv-view-section={section.key} dir="auto">{section.label || t('explorer.unknownSender')}</h2>
                )}
                {section.rows.map((row) => {
                  const month = monthStarts.get(keyOf(row));
                  return (
                    <div key={keyOf(row)} className="mv-search__item" style={{ height: `${height}px` }} data-mv-month={month}
                      ref={month ? (el) => { monthRows.current[month] = el; } : undefined}>
                      <MessageRow row={row} index={order.get(keyOf(row))} onOpen={onOpen} onSwipe={onSwipe} onHold={hold} />
                    </div>
                  );
                })}
              </React.Fragment>
            ))}
            {list.state === 'more' && <p className="mv-search__note" role="status">{t('views.preview.running')}</p>}
          </div>
        )}
      </div>
      {wheelNode}
    </section>
  );
}
