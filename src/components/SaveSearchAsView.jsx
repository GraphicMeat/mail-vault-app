import { useSearchStore } from '../stores/searchStore';
import React, { useState } from 'react';
import { Bookmark } from 'lucide-react';
import { useViewStore, MAX_FREE_VIEWS } from '../stores/viewStore';
import { useSettingsStore, hasPremiumAccess } from '../stores/settingsStore';
import { useTagStore } from '../stores/tagStore';
import { useT } from '../i18n/index.js';
import { deskText } from '../ui/mail/translate.js';

const reasons = {
  local: 'search.location.vault',
  server: 'search.location.server',
  folder: 'common.folder',
  accounts: 'views.filter.accounts',
  fields: 'views.filter.fields',
  tags: 'views.filter.tags',
};

/// Turn the search on screen into a saved view. The definition comes from the
/// search itself, so what you get back is what you were looking at.
export function SaveSearchAsView({ listFilters, disabled = false }) {
  const t = useT();
  const tags = useTagStore(state => state.tags);
  // The same door the + on the Views page goes through: the cap is decided in
  // one place, or saving a search would quietly be the way around it.
  const createView = useViewStore(state => state.createView);
  const openView = useViewStore(state => state.openView);
  const defFromSearch = useViewStore(state => state.defFromSearch);
  const definition = useSearchStore(state => state.searchViewDefinition);
  const premium = useSettingsStore(state => hasPremiumAccess(state.billingProfile));
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [refused, setRefused] = useState(false);

  const close = () => {
    setOpen(false);
    setName('');
    setRefused(false);
  };
  const submit = async (event) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || definition?.unsupported) return;
    const view = {
      id: globalThis.crypto?.randomUUID?.() || `view-${Date.now()}`,
      name: trimmed,
      icon: 'tag',
      position: 0,
      builtin: null,
      def: { ...(definition || defFromSearch(tags)), ...listFilters },
    };
    const reply = await createView(view, premium);
    if (!reply.ok) { setRefused(true); return; }
    close();
    await openView(view);
  };

  if (!open || disabled) {
    return <button type="button" className="sidebar-view-save" data-testid="save-search-as-view" disabled={disabled}
      onClick={() => setOpen(true)} title={t('views.saveSearch')}>
      <Bookmark size={12} aria-hidden="true" />
      {t('views.saveSearchShort')}
    </button>;
  }

  if (definition?.unsupported) {
    const filters = definition.unsupported.map(reason => t(reasons[reason])).join(', ');
    return <span className="sidebar-view-save-form">
      <span role="status">{deskText('Remove these filters to save a view ({filters}).', { filters })}</span>
      <button type="button" onClick={close}>{t('common.cancel')}</button>
    </span>;
  }

  return <form className="sidebar-view-save-form" data-testid="save-view-form" onSubmit={submit}>
    <input data-testid="save-view-name" value={name} autoFocus maxLength={80}
      aria-label={t('views.saveSearch')} placeholder={t('views.saveSearch')}
      onChange={event => setName(event.target.value)}
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }} />
    <button type="button" onClick={close}>{t('common.cancel')}</button>
    <button type="submit" disabled={!name.trim()}>{t('common.save')}</button>
    {refused && <p role="status" data-testid="save-view-refused">{t('views.limitReached', { max: MAX_FREE_VIEWS })}</p>}
  </form>;
}
