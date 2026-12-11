// Desktop's view builder and keyword hovercards (components/email/ViewBuilderPanel.jsx,
// KeywordHovercard.jsx) on the phone, as a sheet from the viewer's More: the open message's
// distinctive words (engine `mobile.views.keywords`, ranked like desktop) and its sender as chips,
// added to a saved view or made into a new one. Tap a chip to pick it; long press a word for who
// sends it and about what (`mobile.views.keywordDetail`), desktop's hovercard. The view's query and
// rules are desktop's (utils/queryGroups, utils/senderRules); the engine saves and runs the view.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import Sheet from './Sheet.jsx';
import { useT } from './i18n.js';
import { daemonCall } from './transport.js';
import { useViewStore, ensureViews } from './views.js';
import { useMobileStore } from './store.js';
import { useLongPress } from './gestures/useLongPress.js';
import { useBackLayer } from './backStack.js';
import { useMask } from './privacy.jsx';
import { Button } from '../components/ui/Button.jsx';
import { appendTerms, parseGroups, serializeGroups } from '../utils/queryGroups.js';
import { senderChoices, normalizeSender } from '../utils/senderRules.js';
import { MAX_FREE_VIEWS } from '../utils/viewLimit.js';
import { viewLabel } from '../utils/viewLabel.js';

const KINDS = [
  { kind: 'identifier', labelKey: 'viewBuilder.identifiers' },
  { kind: 'phrase', labelKey: 'viewBuilder.phrases' },
  { kind: 'word', labelKey: 'viewBuilder.words' },
];
const STATE_KEYS = { loading: 'viewBuilder.loading', unavailable: 'viewBuilder.unavailable', empty: 'viewBuilder.empty', error: 'viewBuilder.error' };
const NOTICE_KEYS = { added: 'viewBuilder.added', created: 'viewBuilder.created', blocked: 'viewBuilder.blocked', saveFailed: 'viewBuilder.saveFailed' };

const newId = () => globalThis.crypto?.randomUUID?.() || `view-${Date.now()}`;
const uniq = (list) => [...new Set((list || []).map(normalizeSender).filter(Boolean))];
const viewName = (view, t) => viewLabel(view, t);
export const queryIsEmpty = (view) => !serializeGroups(parseGroups(view?.def?.query || ''));

/** One chip: tap picks it; a long press (words only) opens its card. */
function Chip({ text, checked, onToggle, onHold, testId }) {
  const ref = useRef(null);
  const held = useRef(false);
  useLongPress(ref, { enabled: !!onHold, onFire: () => { held.current = true; onHold?.(); } });
  return (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={checked}
      data-testid={testId}
      className={`mv-vb__chip${checked ? ' mv-vb__chip--on' : ''}`}
      onClick={() => { if (held.current) { held.current = false; return; } onToggle(); }}
      onContextMenu={onHold ? (e) => { e.preventDefault(); onHold(); } : undefined}
    >
      {checked && <Check size={12} aria-hidden="true" />}
      <span dir="auto">{text}</span>
    </button>
  );
}

/** Desktop's hovercard as a sheet: who sends `term` and about what. */
export function KeywordCard({ term, accountId, onClose }) {
  const t = useT();
  const mask = useMask();
  const [state, setState] = useState({ status: 'loading' });
  useBackLayer(true, onClose);
  useEffect(() => {
    let live = true;
    daemonCall('mobile.views.keywordDetail', { term, ...(accountId ? { accountId } : {}) }).then(
      (r) => { if (live) setState(r?.available ? { status: 'ready', ...r } : { status: 'unavailable' }); },
      () => { if (live) setState({ status: 'error' }); },
    );
    return () => { live = false; };
  }, [term, accountId]);
  let body;
  if (state.status === 'loading') body = <p className="mv-sheet__note">{t('viewBuilder.detailLoading')}</p>;
  else if (state.status === 'error') body = <p className="mv-sheet__note">{t('viewBuilder.detailError')}</p>;
  else if (state.status === 'unavailable') body = <p className="mv-sheet__note">{t('viewBuilder.detailUnavailable')}</p>;
  else if (!state.senders?.length && !state.subjects?.length) body = <p className="mv-sheet__note">{t('common.noMatches')}</p>;
  else {
    body = (
      <>
        {state.senders.length > 0 && (
          <section className="mv-vb__group">
            <h3 className="mv-vb__label">{t('viewBuilder.topSenders')}</h3>
            <ul className="mv-vb__list" data-testid="keyword-card-senders">
              {state.senders.map((s) => (
                <li key={s.address}><span dir="auto">{mask(s.name || s.address, s.name ? 'name' : 'email')}</span><span className="mv-vb__count">{s.count}</span></li>
              ))}
            </ul>
          </section>
        )}
        {state.subjects.length > 0 && (
          <section className="mv-vb__group">
            <h3 className="mv-vb__label">{t('viewBuilder.topSubjects')}</h3>
            <ul className="mv-vb__list" data-testid="keyword-card-subjects">
              {state.subjects.map((s) => (
                <li key={s.subject}><span dir="auto">{mask(s.subject)}</span><span className="mv-vb__count">{s.count}</span></li>
              ))}
            </ul>
          </section>
        )}
      </>
    );
  }
  return (
    <Sheet kind="sheet" label={term} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title" dir="auto">{mask(term)}</h2>
      {body}
    </Sheet>
  );
}

export default function ViewBuilder({ accountId, folder, row, onClose }) {
  const t = useT();
  const mask = useMask();
  const views = useViewStore((s) => s.views);
  const premium = useMobileStore((s) => !!s.premium?.premium);
  const [load, setLoad] = useState({ status: 'loading', keywords: [] });
  const [selected, setSelected] = useState(() => new Set());
  const [senders, setSenders] = useState(() => new Set());
  const [targetId, setTargetId] = useState(null);
  const [mailboxOnly, setMailboxOnly] = useState(false);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [card, setCard] = useState(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => { void ensureViews(); }, []);

  useEffect(() => {
    let live = true;
    setLoad({ status: 'loading', keywords: [] });
    daemonCall('mobile.views.keywords', { accountId, folder, uid: row.uid }).then(
      (r) => {
        if (!live) return;
        const keywords = Array.isArray(r?.keywords) ? r.keywords.filter((k) => k?.term) : [];
        if (!r?.available) setLoad({ status: 'unavailable', keywords: [] });
        else setLoad({ status: keywords.length ? 'ready' : 'empty', keywords });
      },
      () => { if (live) setLoad({ status: 'error', keywords: [] }); },
    );
    return () => { live = false; };
  }, [accountId, folder, row.uid]);

  const rows = KINDS
    .map(({ kind, labelKey }) => ({ kind, labelKey, items: load.keywords.filter((k) => (k.kind || 'word') === kind) }))
    .filter((r) => r.items.length);
  const terms = load.keywords.map((k) => k.term).filter((term) => selected.has(term));
  const choices = useMemo(() => senderChoices(row.fromAddress), [row.fromAddress]);
  const pickedSenders = choices.filter((c) => senders.has(c));
  const target = views.find((v) => v.id === targetId) || views[0] || null;
  const nothing = terms.length === 0 && pickedSenders.length === 0;

  const flip = (set, value) => {
    set((prev) => {
      const next = new Set(prev);
      if (next.has(value)) next.delete(value); else next.add(value);
      return next;
    });
    setArmed(false);
    setNotice(null);
  };

  const finish = (kind) => {
    if (!alive.current) return;
    setNotice(kind);
    if (kind === 'added' || kind === 'created') { setSelected(new Set()); setSenders(new Set()); }
  };

  const save = async (fn) => {
    setBusy(true);
    try { await fn(); } catch { finish('saveFailed'); } finally { if (alive.current) setBusy(false); }
  };

  const addTo = (confirmed) => {
    if (nothing || !target || busy) return;
    // Words added to a view that searches for none narrow it to those words (desktop asks first).
    if (!confirmed && terms.length && queryIsEmpty(target)) { setArmed(true); setNotice(null); return; }
    setArmed(false);
    return save(async () => {
      const def = target.def || {};
      const next = { ...def, query: appendTerms(def.query || '', terms) };
      if (pickedSenders.length) {
        next.senders = uniq([...(def.senders || []), ...pickedSenders]);
        next.excludeSenders = uniq(def.excludeSenders).filter((s) => !pickedSenders.includes(s));
      }
      await useViewStore.getState().saveView({ ...target, def: next });
      finish('added');
    });
  };

  const blockSender = () => {
    if (!target || !choices[0] || busy) return;
    return save(async () => {
      const def = target.def || {};
      const block = [choices[0]];
      await useViewStore.getState().saveView({
        ...target,
        def: { ...def, senders: uniq(def.senders).filter((s) => !block.includes(s)), excludeSenders: uniq([...(def.excludeSenders || []), ...block]) },
      });
      finish('blocked');
    });
  };

  const create = () => {
    if (nothing || busy) return;
    setArmed(false);
    return save(async () => {
      const allowed = uniq(pickedSenders);
      const name = terms.map((x) => String(x).trim()).find(Boolean) || allowed[0] || '';
      const view = {
        id: newId(), name, icon: 'tag', position: 0, builtin: null,
        def: {
          query: appendTerms('', terms),
          accounts: accountId ? [accountId] : [],
          mailboxes: mailboxOnly && folder ? [folder] : [],
          ...(allowed.length ? { senders: allowed } : {}),
        },
      };
      const reply = await useViewStore.getState().createView(view, premium);
      finish(reply?.ok ? 'created' : reply?.reason === 'limit' ? 'limit' : 'saveFailed');
    });
  };

  return (
    <>
    <Sheet kind="sheet" label={t('viewBuilder.title')} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{t('viewBuilder.title')}</h2>
      <div className="mv-vb" data-testid="view-builder">
        {load.status !== 'ready' && <p className="mv-sheet__note" data-testid="view-builder-state">{t(STATE_KEYS[load.status])}</p>}
        {load.status === 'ready' && (
          <div role="group" aria-label={t('viewBuilder.title')}>
            {rows.map(({ kind, labelKey, items }) => (
              <section key={kind} className="mv-vb__group" data-testid={`view-builder-row-${kind}`}>
                {rows.length > 1 && <h3 className="mv-vb__label">{t(labelKey)}</h3>}
                <div className="mv-vb__chips">
                  {items.map(({ term }) => (
                    <Chip key={term} text={mask(term)} checked={selected.has(term)} onToggle={() => flip(setSelected, term)} onHold={() => setCard(term)} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
        {(load.status === 'ready' || load.status === 'empty') && (
          <>
            {choices.length > 0 && (
              <section className="mv-vb__group" role="group" aria-label={t('viewBuilder.senders')}>
                <h3 className="mv-vb__label">{t('viewBuilder.senders')}</h3>
                <div className="mv-vb__chips">
                  {choices.map((c, i) => (
                    <Chip key={c} testId={`view-builder-sender-${i}`} text={mask(c, c.includes('@') ? 'email' : 'text')} checked={senders.has(c)} onToggle={() => flip(setSenders, c)} />
                  ))}
                </div>
              </section>
            )}
            {views.length > 0 && (
              <label className="mv-vb__target">
                <span>{t('viewBuilder.addTo')}</span>
                <select value={target?.id || ''} onChange={(e) => { setTargetId(e.target.value); setArmed(false); }} aria-label={t('viewBuilder.addTo')}>
                  {views.map((v) => <option key={v.id} value={v.id}>{viewName(v, t)}</option>)}
                </select>
              </label>
            )}
            {folder && (
              <label className="mv-vb__check">
                <input type="checkbox" className="custom-checkbox" checked={mailboxOnly} onChange={(e) => setMailboxOnly(e.target.checked)} />
                {t('viewBuilder.thisMailboxOnly')}
              </label>
            )}
            {armed && (
              <div className="mv-vb__warn">
                <p role="alert">{t('viewBuilder.emptyQueryWarning')}</p>
                <Button variant="secondary" size="touch" disabled={busy} onClick={() => addTo(true)}>{t('viewBuilder.confirm')}</Button>
              </div>
            )}
            {notice && (
              <p role="status" className="mv-sheet__note" data-testid="view-builder-notice">
                {notice === 'limit' ? t('views.limitReached', { max: MAX_FREE_VIEWS }) : t(NOTICE_KEYS[notice])}
              </p>
            )}
            <div className="mv-vb__actions">
              {target && choices[0] && (
                <Button variant="link" size="touch" disabled={busy} onClick={blockSender}>
                  {t('viewBuilder.blockSender', { view: viewName(target, t) })}
                </Button>
              )}
              {target && (
                <Button variant="secondary" size="touch" disabled={nothing || busy} onClick={() => addTo(false)}>{t('viewBuilder.addTo')}</Button>
              )}
              <Button variant="primary" size="touch" disabled={nothing || busy} onClick={create}>{t('viewBuilder.newView')}</Button>
            </div>
          </>
        )}
      </div>
    </Sheet>
    {card && <KeywordCard term={card} accountId={accountId} onClose={() => setCard(null)} />}
    </>
  );
}
