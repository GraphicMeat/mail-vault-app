// Desktop's "Save this search as a view" (SaveSearchAsView.jsx) on the phone's search screen: the
// typed search becomes a view through desktop's definition (utils/viewDefFromSearch.js), saved by
// the engine (`mobile.views.save`), which refuses past the free plan's cap (PREMIUM_REQUIRED).
import React, { useState } from 'react';
import { useT } from './i18n.js';
import { useViewStore } from './views.js';
import { useTagStore } from './tags.js';
import { viewDefFromSearch } from '../utils/viewDefFromSearch.js';
import { MAX_FREE_VIEWS } from '../utils/viewLimit.js';
import { Button } from '../components/ui/Button.jsx';
import { errorKey } from './errors.js';

const newId = () => globalThis.crypto?.randomUUID?.() || `view-${Date.now()}`;

export default function SaveSearchView({ query }) {
  const t = useT();
  const [phase, setPhase] = useState('idle'); // idle | naming | saving | done | refused | failed
  const [name, setName] = useState('');
  const [code, setCode] = useState(null);
  const submit = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || phase === 'saving') return;
    setPhase('saving');
    const def = viewDefFromSearch(query, useTagStore.getState().tags || []);
    try {
      await useViewStore.getState().saveView({ id: newId(), name: trimmed, icon: 'tag', position: 0, builtin: null, def });
      setPhase('done');
      setName('');
    } catch (err) {
      setCode(err?.code ?? null);
      setPhase(err?.code === 'PREMIUM_REQUIRED' ? 'refused' : 'failed');
    }
  };
  if (phase === 'idle' || phase === 'done') {
    return (
      <div className="mv-search__save">
        <Button variant="link" size="touch" aria-label={t('views.saveSearch')} onClick={() => setPhase('naming')}>
          {t('views.saveSearchShort')}
        </Button>
        {phase === 'done' && <span data-mv-save-view-done role="status">✓</span>}
      </div>
    );
  }
  return (
    <form className="mv-search__save mv-search__save--form" onSubmit={submit}>
      <input
        className="mv-search__save-name"
        value={name}
        autoFocus
        maxLength={80}
        dir="auto"
        aria-label={t('views.name')}
        placeholder={t('views.name')}
        onChange={(e) => setName(e.target.value)}
      />
      <Button type="submit" variant="primary" size="touch" disabled={!name.trim() || phase === 'saving'}>{t('common.save')}</Button>
      {phase === 'refused' && <p className="mv-search__note" data-mv-save-view-refused role="status">{t('views.limitReached', { max: MAX_FREE_VIEWS })}</p>}
      {phase === 'failed' && <p className="mv-search__note" role="alert">{t(errorKey(code))}</p>}
    </form>
  );
}
