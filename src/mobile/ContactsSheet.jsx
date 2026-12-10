// Desktop's contacts picker (src/components/ContactsPicker.jsx) as a compose sheet, opened from a
// recipient line's people button. The engine ranks every address the phone's mail holds
// (`mobile.contacts.top`, contacts.rs): Latest or Most popular, for the From account first (the
// desktop's default) or All. The field's own recipients are left out; a tap hands `onPick` the
// contact as one entry ("Name <address>", quoted when the name needs it) and the sheet stays open
// for the next one.
import React, { useEffect, useMemo, useState } from 'react';
import { Clock, Star } from 'lucide-react';
import { daemonCall } from './transport.js';
import { useT } from './i18n.js';
import { useMobileStore } from './store.js';
import { Avatar } from './AccountSwitcher.jsx';
import { formatContact } from '../utils/formatContact.js';
import { withoutRecipients } from '../shared/recipientTokens.js';
import { displayText } from '../utils/bidiText.js';
import Sheet from './Sheet.jsx';
import { Button } from '../components/ui/Button.jsx';

const NONE = { latest: [], popular: [] };

export default function ContactsSheet({ field, accountId = null, exclude = [], onPick, onClose }) {
  const t = useT();
  const accounts = useMobileStore((s) => s.accounts);
  const [filter, setFilter] = useState(accountId);
  const [tab, setTab] = useState('latest');
  const [lists, setLists] = useState(NONE);
  const shownFilter = filter && accounts.some((a) => a.id === filter) ? filter : null;
  useEffect(() => {
    let live = true;
    daemonCall('mobile.contacts.top', { accountId: shownFilter, limit: 50 }).then(
      (v) => { if (live) setLists(v || NONE); },
      () => { if (live) setLists(NONE); },
    );
    return () => { live = false; };
  }, [shownFilter]);
  const list = useMemo(
    () => withoutRecipients(Array.isArray(lists[tab]) ? lists[tab] : [], exclude),
    [lists, tab, exclude],
  );
  const bare = String(field || '').replace(/[:：]\s*$/, '');
  const title = t('compose.pickFromContacts', { field: bare });

  return (
    <Sheet kind="sheet" label={title} onClose={onClose}>
      <div className="mv-contacts" data-mv-contacts-sheet>
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title">{title}</h2>
        {accounts.length > 1 && (
          <div className="mv-contacts__accounts">
            <button type="button" className="mv-contacts__chip" aria-pressed={shownFilter === null} aria-label={t('contacts.all')} title={t('contacts.allAccounts')} onClick={() => setFilter(null)}>
              {t('contacts.all')}
            </button>
            {accounts.map((a) => (
              <button key={a.id} type="button" className="mv-contacts__chip" aria-pressed={shownFilter === a.id} aria-label={a.email} onClick={() => setFilter(a.id)}>
                <Avatar account={a} small />
              </button>
            ))}
          </div>
        )}
        <div className="mv-contacts__tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'latest'} className="mv-contacts__tab" onClick={() => setTab('latest')}>
            <Clock size={14} aria-hidden="true" />
            {t('contacts.latest')}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'popular'} className="mv-contacts__tab" onClick={() => setTab('popular')}>
            <Star size={14} aria-hidden="true" />
            {t('contacts.mostPopular')}
          </button>
        </div>
        {list.length === 0 ? (
          <p className="mv-contacts__empty">{t('contacts.noContactsYet')}</p>
        ) : (
          <ul className="mv-contacts__list">
            {list.map((c) => {
              const name = displayText(c.name, '');
              return (
                <li key={c.address}>
                  <button type="button" className="mv-contacts__row" data-mv-contact={c.address} onClick={() => onPick(formatContact(c))}>
                    <span className="mv-contacts__initial" aria-hidden="true">{(Array.from(name || c.address)[0] || '?').toUpperCase()}</span>
                    <span className="mv-contacts__who">
                      {name && <strong dir="auto">{name}</strong>}
                      <span dir="auto">{c.address}</span>
                    </span>
                    {tab === 'popular' && <span className="mv-contacts__count">{`×${c.count}`}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="mv-acct__actions">
          <Button variant="primary" size="touch" onClick={onClose}>{t('common.done')}</Button>
        </div>
      </div>
    </Sheet>
  );
}
