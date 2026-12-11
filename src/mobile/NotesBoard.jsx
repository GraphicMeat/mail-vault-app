// Desktop's Notes to Self board (components/notes/NotesBoard.jsx, NoteCard.jsx) on the phone: a
// full-screen layer from the folder drawer. The engine finds the notes (`mobile.notes.list`, mail an
// account sent only to itself) and sorts them into desktop's columns (`#tag`, Photos, Files, Links,
// Notes); the phone shows one column at a time under a row of column chips, and a filter. A card
// opens its message, stars it (every copy), opens or copies its link, and Done hides it (the app
// tag `Done`, as desktop marks it: `mobile.notes.setDone`).
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, Star } from 'lucide-react';
import { displayText } from '../utils/bidiText.js';
import { daemonCall } from './transport.js';
import { formatEmailDate } from './format.js';
import { useT } from './i18n.js';
import { useMask } from './privacy.jsx';
import { BackButton } from './icons.jsx';
import { Button } from '../components/ui/Button.jsx';

const ORDER = ['Notes', 'Links', 'Files', 'Photos'];

/** Columns in desktop's order: tags first (as found), then the fixed four that hold cards. */
export function columnsOf(cards) {
  const seen = [];
  for (const c of cards) if (!seen.includes(c.column)) seen.push(c.column);
  const tags = seen.filter((c) => !ORDER.includes(c));
  return [...tags, ...ORDER.filter((c) => seen.includes(c))];
}

export default function NotesBoard({ onOpen, onClose }) {
  const t = useT();
  const mask = useMask();
  const [state, setState] = useState({ status: 'loading', cards: [] });
  const [column, setColumn] = useState(null);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState(null);

  const load = useCallback(() => {
    daemonCall('mobile.notes.list', {}).then(
      (r) => setState({ status: 'ready', cards: Array.isArray(r?.cards) ? r.cards : [] }),
      () => setState((s) => ({ status: s.cards.length ? 'ready' : 'failed', cards: s.cards })),
    );
  }, []);
  useEffect(load, [load]);

  const columns = useMemo(() => columnsOf(state.cards), [state.cards]);
  const shown = column && columns.includes(column) ? column : columns[0] || null;
  const needle = filter.trim().toLocaleLowerCase();
  const cards = state.cards.filter((c) => c.column === shown
    && (!needle || `${c.subject} ${c.snippet} ${(c.links || []).join(' ')}`.toLocaleLowerCase().includes(needle)));

  const act = async (fn) => {
    setError(null);
    try { await fn(); } catch { setError(t('notes.actionFailed')); }
    load();
  };
  const done = (card) => act(() => daemonCall('mobile.notes.setDone', { items: card.copies, done: true }));
  const star = (card) => act(async () => {
    const kind = card.starred ? 'unflag' : 'flag';
    for (const c of card.copies) await daemonCall('mobile.actions.apply', { accountId: c.accountId, folder: c.folder, uids: [c.uid], kind });
  });
  const copy = (url) => navigator.clipboard?.writeText(url).catch(() => {});

  return (
    <section className="mv-drafts mv-notes" role="dialog" aria-modal="true" aria-label={t('notes.title')} data-mv-notes>
      <header className="mv-compose__bar">
        <BackButton aria-label={t('notes.back')} onClick={onClose} />
        <h1 className="mv-compose__title">{t('notes.title')}</h1>
      </header>
      <div className="mv-notes__tools">
        <input type="search" className="mv-notes__filter" value={filter} placeholder={t('notes.filter')} aria-label={t('notes.filter')} onChange={(e) => setFilter(e.target.value)} />
      </div>
      {columns.length > 0 && (
        <div className="mv-notes__columns" role="tablist" aria-label={t('notes.title')}>
          {columns.map((c) => {
            const count = state.cards.filter((x) => x.column === c).length;
            return (
              <button key={c} type="button" role="tab" aria-selected={c === shown} className={`mv-vb__chip${c === shown ? ' mv-vb__chip--on' : ''}`} onClick={() => setColumn(c)}>
                <span dir="auto">{c}</span><span className="mv-vb__count">{count}</span>
              </button>
            );
          })}
        </div>
      )}
      {error && <p className="mv-drafts__empty" role="alert">{error}</p>}
      {state.status === 'loading' && <p className="mv-drafts__empty">{t('notes.loading')}</p>}
      {state.status === 'failed' && <p className="mv-drafts__empty">{t('notes.failed')}</p>}
      {state.status === 'ready' && state.cards.length === 0 && <p className="mv-drafts__empty">{t('notes.empty')}</p>}
      {state.status === 'ready' && state.cards.length > 0 && cards.length === 0 && <p className="mv-drafts__empty">{t('notes.noMatches')}</p>}
      <ul className="mv-notes__cards">
        {cards.map((card) => {
          const subject = mask(displayText(card.subject, '')) || t('common.noSubject');
          return (
            <li key={card.key} className="mv-notes__card" data-mv-note={card.key}>
              <button type="button" className="mv-notes__open" onClick={() => onOpen(card.row)}>
                <span className="mv-notes__subject" dir="auto">{subject}</span>
                {card.snippet && <span className="mv-notes__snippet" dir="auto">{mask(card.snippet)}</span>}
                <span className="mv-notes__date">{formatEmailDate(card.dateMs)}</span>
              </button>
              {card.links?.length > 0 && (
                <div className="mv-notes__links" aria-label={t('notes.links')}>
                  {card.links.map((url) => (
                    <span key={url} className="mv-notes__link">
                      <span className="mv-notes__url" dir="ltr">{url}</span>
                      {/* A link leaves the app as any _blank link does (the shell opens the browser). */}
                      <a className="mv-notes__go" href={url} target="_blank" rel="noopener noreferrer" aria-label={t('notes.openLink')}><ExternalLink size={16} aria-hidden="true" /></a>
                      <Button variant="ghost" size="touch" icon aria-label={t('notes.copyLink')} onClick={() => copy(url)}><Copy size={16} aria-hidden="true" /></Button>
                    </span>
                  ))}
                </div>
              )}
              <div className="mv-notes__actions">
                <Button variant="ghost" size="touch" icon aria-pressed={card.starred} aria-label={t(card.starred ? 'notes.unstar' : 'notes.star')} onClick={() => star(card)}>
                  <Star size={18} aria-hidden="true" fill={card.starred ? 'currentColor' : 'none'} />
                </Button>
                <Button variant="ghost" size="touch" icon aria-label={t('notes.markDone')} onClick={() => done(card)}>
                  <Check size={18} aria-hidden="true" />
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
