// Desktop's Contacts workspace (components/contacts/ContactsView.jsx, PersonCard, SendersList) on
// the phone: a full-screen layer from the folder drawer with desktop's scopes Favorites (VIP),
// Contacts and Senders, and a search. People are core's people store on the phone (engine
// `mobile.people.*`, people.rs); senders are the phone's own mail (`mobile.contacts.top`). A person
// opens a sheet: their addresses (tap one to write to it), VIP, notes, delete. A sender can be saved
// as a contact. Merging, the review queue, vCard import/export and activity stay on desktop.
import React, { useCallback, useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import Sheet from './Sheet.jsx';
import { daemonCall } from './transport.js';
import { useT } from './i18n.js';
import { useMask } from './privacy.jsx';
import { useBackLayer } from './backStack.js';
import { BackButton } from './icons.jsx';
import { Button } from '../components/ui/Button.jsx';
import { ToggleSwitch } from '../components/ui/ToggleSwitch.jsx';

const SCOPES = [['favorites', 'contacts.scope.favorites'], ['contacts', 'contacts.scope.contacts'], ['senders', 'contacts.scope.senders']];

function PersonSheet({ id, onEmail, onChanged, onClose }) {
  const t = useT();
  const mask = useMask();
  const [person, setPerson] = useState(null);
  const [notes, setNotes] = useState('');
  const [asking, setAsking] = useState(false);
  useBackLayer(true, onClose);
  useEffect(() => {
    daemonCall('mobile.people.get', { id }).then((r) => { setPerson(r.person); setNotes(r.person.notes || ''); }, onClose);
  }, [id, onClose]);
  const patch = async (p) => {
    const r = await daemonCall('mobile.people.update', { id, patch: p });
    setPerson(r.person);
    onChanged();
  };
  const remove = async () => {
    await daemonCall('mobile.people.delete', { id });
    onChanged();
    onClose();
  };
  if (!person) return null;
  const name = person.displayName || person.emails[0]?.address || '';
  return (
    <Sheet kind="sheet" label={name} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title" dir="auto">{mask(name, 'name')}</h2>
      <div className="mv-people__sheet" data-mv-person={id}>
        <h3 className="mv-vb__label">{t('contacts.field.emails')}</h3>
        <ul className="mv-people__emails">
          {person.emails.map((e) => (
            <li key={e.address}>
              <button type="button" className="mv-people__email" aria-label={`${t('contacts.action.email')} ${e.address}`} onClick={() => onEmail(e.address)}>
                <span dir="ltr">{mask(e.address, 'email')}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="mv-people__row">
          <span>{t('contacts.vip')}</span>
          <ToggleSwitch active={person.vip} onClick={() => patch({ vip: !person.vip })} label={t('contacts.vip')} />
        </div>
        <label className="mv-people__notes">
          <span className="mv-vb__label">{t('contacts.field.notes')}</span>
          <textarea value={notes} rows={3} dir="auto" onChange={(e) => setNotes(e.target.value)} onBlur={() => { if (notes !== (person.notes || '')) patch({ notes }); }} />
        </label>
        {asking ? (
          <div className="mv-vb__warn">
            <p role="alert">{t('contacts.deleteConfirm')}</p>
            <Button variant="danger" size="touch" onClick={remove}>{t('contacts.delete')}</Button>
          </div>
        ) : (
          <Button variant="link" size="touch" onClick={() => setAsking(true)}>{t('contacts.delete')}</Button>
        )}
      </div>
    </Sheet>
  );
}

export default function Contacts({ onEmail, onClose }) {
  const t = useT();
  const mask = useMask();
  const [scope, setScope] = useState('contacts');
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState(null);
  const [senders, setSenders] = useState(null);
  const [open, setOpen] = useState(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: '', email: '' });
  const [version, setVersion] = useState(0);
  const changed = useCallback(() => setVersion((v) => v + 1), []);
  const closePerson = useCallback(() => setOpen(null), []);

  useEffect(() => {
    if (scope === 'senders') return undefined;
    let live = true;
    daemonCall('mobile.people.list', { query: query.trim() || undefined, vipOnly: scope === 'favorites' }).then(
      (r) => { if (live) setPeople(r?.people || []); },
      () => { if (live) setPeople([]); },
    );
    return () => { live = false; };
  }, [scope, query, version]);
  useEffect(() => {
    if (scope !== 'senders') return undefined;
    let live = true;
    daemonCall('mobile.contacts.top', { limit: 200 }).then(
      (r) => { if (live) setSenders(r?.popular || []); },
      () => { if (live) setSenders([]); },
    );
    return () => { live = false; };
  }, [scope, version]);

  const save = async (name, email) => {
    await daemonCall('mobile.people.create', { displayName: name || '', emails: email ? [email] : [] });
    changed();
  };
  const needle = query.trim().toLocaleLowerCase();
  const shownSenders = (senders || []).filter((s) => !needle || `${s.name} ${s.address}`.toLocaleLowerCase().includes(needle));

  return (
    <section className="mv-drafts mv-people" role="dialog" aria-modal="true" aria-label={t('contacts.title')} data-mv-contacts>
      <header className="mv-compose__bar">
        <BackButton aria-label={t('contacts.back')} onClick={onClose} />
        <h1 className="mv-compose__title">{t('contacts.title')}</h1>
        <Button variant="link" size="touch" onClick={() => setAdding((a) => !a)}>{t('contacts.new')}</Button>
      </header>
      <div className="mv-notes__tools">
        <input type="search" className="mv-notes__filter" value={query} placeholder={t('contacts.search')} aria-label={t('contacts.search')} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {adding && (
        <form className="mv-people__new" onSubmit={(e) => { e.preventDefault(); if (!draft.name.trim() && !draft.email.trim()) return; void save(draft.name.trim(), draft.email.trim()).then(() => { setDraft({ name: '', email: '' }); setAdding(false); }); }}>
          <input value={draft.name} aria-label={t('contacts.field.name')} placeholder={t('contacts.field.name')} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <input value={draft.email} type="email" aria-label={t('contacts.field.emails')} placeholder={t('contacts.field.emails')} onChange={(e) => setDraft({ ...draft, email: e.target.value })} />
          <Button type="submit" variant="primary" size="touch">{t('contacts.action.save')}</Button>
        </form>
      )}
      <div className="mv-notes__columns" role="tablist" aria-label={t('contacts.title')}>
        {SCOPES.map(([value, key]) => (
          <button key={value} type="button" role="tab" aria-selected={scope === value} className={`mv-vb__chip${scope === value ? ' mv-vb__chip--on' : ''}`} onClick={() => setScope(value)}>
            {t(key)}
          </button>
        ))}
      </div>
      {scope !== 'senders' && people && people.length === 0 && <p className="mv-drafts__empty">{t(query ? 'contacts.empty' : 'contacts.noContactsYet')}</p>}
      {scope !== 'senders' && (
        <ul className="mv-insights__senders">
          {(people || []).map((p) => (
            <li key={p.id}>
              <button type="button" className="mv-explorer__group" onClick={() => setOpen(p.id)}>
                <span className="mv-explorer__name">
                  <span dir="auto">{mask(p.displayName || p.primaryEmail, 'name')}</span>
                  {p.primaryEmail && <span className="mv-explorer__detail" dir="ltr">{mask(p.primaryEmail, 'email')}</span>}
                </span>
                {p.vip && <Star size={16} aria-label={t('contacts.vip')} fill="currentColor" />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {scope === 'senders' && senders && shownSenders.length === 0 && <p className="mv-drafts__empty">{t('contacts.senders.empty')}</p>}
      {scope === 'senders' && (
        <ul className="mv-insights__senders">
          {shownSenders.map((s) => (
            <li key={s.address} className="mv-people__sender">
              <button type="button" className="mv-explorer__group" onClick={() => onEmail(s.address)}>
                <span className="mv-explorer__name">
                  <span dir="auto">{mask(s.name || s.address, 'name')}</span>
                  {s.name && <span className="mv-explorer__detail" dir="ltr">{mask(s.address, 'email')}</span>}
                </span>
                <span className="mv-explorer__meta"><span>{s.count}</span></span>
              </button>
              <Button variant="link" size="touch" aria-label={`${t('contacts.action.save')} ${s.address}`} onClick={() => save(s.name, s.address)}>{t('contacts.action.save')}</Button>
            </li>
          ))}
        </ul>
      )}
      {open && <PersonSheet id={open} onEmail={onEmail} onChanged={changed} onClose={closePerson} />}
    </section>
  );
}
