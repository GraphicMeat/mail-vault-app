// Settings > Accounts > Groups as a view: a card per group holding its own accounts, and a last card
// for the accounts in no group. An account moves by dragging it onto a card (a mouse takes the whole
// row, a finger its grip) or by its Move to list. The icon opens the emoji picker; Edit group (…)
// opens the name, the colour (a preset, the colour well, or a pasted hex code) and Delete. The app
// feeds the cards and writes every change (desktop: GroupsSettings.jsx from the settings store); the
// view holds only what is open, dragged or being typed.
//
// `groups`: `[{ name, count, unread, members: [accountId], color, customColor, icon }]`;
// `accounts`: `[{ id, name, email, initial, color }]`; `colors`: the preset swatches.
// `onRename(old, new)` answers 'ok', 'exists' (the name is taken) or 'invalid'; `onCreate(name)`
// answers 'ok', 'exists', 'limit' (no room for another group) or 'invalid'; `onDelete(name)` is asked for by the app (it confirms first);
// `onIcon(name, emoji | null)`, `onColor(name, hex)` and `onResetColor(name)` change one group;
// `onMove(accountId, name | null)` puts an account in a group, or in none. `maskIcons` hides every
// emoji (privacy mode).
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GripVertical, Inbox, MoreHorizontal, Plus, Smile, Trash2 } from 'lucide-react';
import { Button } from '../../ui/Button';
import { ColorSwatches } from './ColorSwatches';
import { ColorField } from './ColorField';
import { EmojiPicker } from './EmojiPicker';
import { useGroupDrag } from './GroupGrip';
import { useT, useViewEnv } from './viewContext';
import { AccountAvatar } from '../../ui/AccountAvatar';

const MAX_NAME = 40;

function NameField({ label, value, onChange, onCommit, onCancel, error, autoFocus }) {
  const { privateInputClass } = useViewEnv();
  const t = useT();
  return (
    <div className="groups-name">
      <input type="text" className={`groups-name-input ${privateInputClass}`} value={value} maxLength={MAX_NAME} autoFocus={autoFocus}
        aria-label={label} aria-invalid={error ? true : undefined} placeholder={t('settings.groups.namePlaceholder')}
        autoComplete="off" spellCheck={false}
        onChange={event => onChange(event.target.value)}
        onBlur={onCommit}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); onCommit(); }
          else if (event.key === 'Escape') { event.stopPropagation(); onCancel(); }
        }} />
      {error && <p className="groups-name-error" role="alert">{error}</p>}
    </div>
  );
}

// The card under the pointer: its group's place in the list (never its name, which privacy mode
// hides), '' for Not in a group, undefined for none.
const cardAt = ({ x, y, list }) => [...list.querySelectorAll('[data-drop-group]')].find(card => {
  const rect = card.getBoundingClientRect();
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
})?.dataset.dropGroup;

function AccountRow({ account, group, groups, maskIcons, drag, onMove, onNewGroup }) {
  const t = useT();
  const { Private, privateAttr: pa } = useViewEnv();
  const pick = value => {
    if (value === 'new') onNewGroup(account.id);
    else if (value === 'none') onMove(account.id, null);
    else if (value) onMove(account.id, groups[Number(value)].name);
  };
  return (
    <li className={`groups-member${drag.drag?.name === account.id ? ' is-dragging' : ''}`}
      onPointerDown={event => {
        if (event.target.closest('button, select')) return;
        if (event.pointerType !== 'mouse' && !event.target.closest('.groups-grip')) return;
        drag.start(event, account.id);
      }}
      onPointerMove={drag.move} onPointerUp={drag.finish} onPointerCancel={drag.cancel} onLostPointerCapture={drag.cancel}>
      <span className="groups-grip" aria-hidden="true"><GripVertical size={16} /></span>
      <AccountAvatar className="groups-member-avatar" aria-hidden="true" color={account.color} initial={account.initial} image={account.image} />
      <span className="groups-member-copy">
        <span className="groups-member-name"><Private kind="name">{account.name}</Private></span>
        <span className="groups-meta"><Private kind="email">{account.email}</Private></span>
      </span>
      <select className="groups-move" aria-label={`${t('settings.groups.moveTo')}: ${pa(account.email, 'email')}`} value=""
        onChange={event => pick(event.target.value)}>
        <option value="" disabled>{t('settings.groups.moveTo')}</option>
        {groups.map((other, index) => other.name !== group && <option key={other.name} value={String(index)}>
          {`${other.icon && !maskIcons ? `${other.icon} ` : ''}${pa(other.name, 'name')}`}
        </option>)}
        <option value="new">{t('settings.groups.newGroup')}</option>
        {group !== null && <option value="none">{t('settings.groups.takeOut')}</option>}
      </select>
    </li>
  );
}

function GroupCard({ group, index, colors, maskIcons, dropping, onRename, onDelete, onIcon, onColor, onResetColor, children }) {
  const t = useT();
  const { Private, privateAttr: pa } = useViewEnv();
  const [text, setText] = useState(group.name);
  const [error, setError] = useState(null);
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => setText(group.name), [group.name]);
  const shown = pa(group.name, 'name');
  const commit = () => {
    const next = text.trim();
    if (!next || next === group.name) { setText(group.name); setError(null); return; }
    const result = onRename(group.name, next);
    if (result === 'exists') setError(t('settings.groups.nameExists'));
    else { setError(null); if (result !== 'ok') setText(group.name); }
  };
  const pick = emoji => { onIcon(group.name, emoji); setPicking(false); };
  return (
    <section className="groups-row" role="group" aria-label={shown} data-drop-group={index} data-drop-target={dropping || undefined}
      style={{ '--group-color': group.color }}>
      <div className="groups-row-head">
        <button type="button" className="groups-icon" aria-label={t('settings.groups.changeIcon') + ': ' + shown}
          aria-expanded={picking} onClick={() => setPicking(open => !open)}>
          {group.icon && !maskIcons ? group.icon : <Smile size={18} aria-hidden="true" />}
        </button>
        <div className="groups-title">
          <h4><Private kind="name">{group.name}</Private></h4>
          <span className="groups-meta">{t('settings.groups.summary', { count: group.count, unread: group.unread })}</span>
        </div>
        <Button variant="ghost" icon aria-label={`${t('settings.groups.editGroup')}: ${shown}`} title={t('settings.groups.editGroup')}
          aria-expanded={editing} onClick={() => setEditing(open => !open)}>
          <MoreHorizontal size={18} aria-hidden="true" />
        </Button>
      </div>
      {picking && <EmojiPicker onPick={pick} onClear={() => pick(null)} onClose={() => setPicking(false)} />}
      {editing && <div className="groups-edit">
        <NameField label={`${t('settings.groups.name')}: ${shown}`} value={text} onChange={value => { setText(value); setError(null); }}
          onCommit={commit} onCancel={() => { setText(group.name); setError(null); }} error={error} />
        <div className="groups-colors">
          <ColorSwatches label={t('settings.accounts.groupColor')} colors={colors} color={group.color}
            onColor={color => onColor(group.name, color)}
            onReset={group.customColor ? () => onResetColor(group.name) : undefined} />
          <ColorField value={group.color} onCommit={color => onColor(group.name, color)}
            colorLabel={`${t('settings.groups.pickColor')}: ${shown}`} hexLabel={`${t('settings.groups.hexColor')}: ${shown}`} />
        </div>
        <Button variant="dangerTint" size="sm" aria-label={`${t('settings.groups.deleteGroup')} ${shown}`} onClick={() => onDelete(group.name)}>
          <Trash2 size={14} aria-hidden="true" />{t('settings.groups.deleteGroup')}
        </Button>
      </div>}
      {children}
    </section>
  );
}

export function GroupsView({ groups, accounts, colors, maskIcons = false, onRename, onCreate, onDelete, onIcon, onColor, onResetColor, onMove }) {
  const t = useT();
  const { Private, privateAttr: pa } = useViewEnv();
  // null, or the new group being named: its text, and the account that asked for it.
  const [draft, setDraft] = useState(null);
  const [draftError, setDraftError] = useState(null);
  const [moved, setMoved] = useState('');
  const closeDraft = () => { setDraft(null); setDraftError(null); };
  // A group keeps its card, and what is open in it, through a rename.
  const keys = useRef({ next: 0, of: new Map() }).current;
  const keyOf = name => {
    const id = name.toLocaleLowerCase();
    if (!keys.of.has(id)) keys.of.set(id, keys.next++);
    return keys.of.get(id);
  };
  const rename = (from, to) => {
    const key = keyOf(from);
    const result = onRename(from, to);
    if (result === 'ok') {
      keys.of.delete(from.toLocaleLowerCase());
      keys.of.set(to.toLocaleLowerCase(), key);
    }
    return result;
  };
  const move = (accountId, name) => {
    onMove(accountId, name);
    const email = accounts.find(account => account.id === accountId)?.email || '';
    setMoved(`${pa(email, 'email')}: ${name === null ? t('settings.groups.noGroup') : pa(name, 'name')}`);
  };
  const commitDraft = () => {
    const name = (draft?.text || '').trim();
    if (!name) { closeDraft(); return; }
    const result = onCreate(name);
    if (result === 'ok') {
      if (draft.accountId) move(draft.accountId, name);
      closeDraft();
    } else setDraftError(t(result === 'limit' ? 'settings.groups.limit' : 'settings.groups.nameExists'));
  };
  const homeOf = id => groups.find(group => group.members.includes(id))?.name ?? null;
  const nameAt = target => (target ? groups[Number(target)].name : null);
  const drag = useGroupDrag((id, target) => {
    const name = nameAt(target);
    if (name !== homeOf(id)) move(id, name);
  }, cardAt);
  const dragged = drag.drag && accounts.find(account => account.id === drag.drag.name);
  const dropping = name => !!dragged && drag.drag.overList && nameAt(drag.drag.beforeName) === name && homeOf(dragged.id) !== name;
  const list = (members, name) => (
    <ul className="groups-members" aria-label={name === null ? t('settings.groups.noGroup') : `${t('settings.groups.members')}: ${pa(name, 'name')}`}>
      {members.map(account => <AccountRow key={account.id} account={account} group={name} groups={groups} maskIcons={maskIcons}
        drag={drag} onMove={move} onNewGroup={accountId => { setDraftError(null); setDraft({ text: '', accountId }); }} />)}
      {members.length === 0 && !dropping(name) && <li className="groups-none">{t('settings.groups.emptyGroup')}</li>}
      {dropping(name) && <li className="groups-drop" aria-hidden="true">{t('settings.groups.dropHere')}</li>}
    </ul>
  );
  return (
    <div className="groups-settings" data-group-list="">
      <div className="groups-top">
        <p className="groups-intro">{t(groups.length === 0 ? 'settings.groups.empty' : 'settings.groups.intro')}</p>
        <Button variant="primary" size="sm" onClick={() => setDraft({ text: '' })}><Plus size={14} aria-hidden="true" />{t('settings.groups.newGroup')}</Button>
      </div>
      {draft !== null && <section className="groups-row groups-row-draft">
        <NameField label={t('settings.groups.name')} value={draft.text} autoFocus
          onChange={text => { setDraft(now => ({ ...now, text })); setDraftError(null); }} onCommit={commitDraft} onCancel={closeDraft} error={draftError} />
      </section>}
      <div className="groups-cards">
        {groups.map((group, index) => (
          <GroupCard key={keyOf(group.name)} group={group} index={index} colors={colors} maskIcons={maskIcons} dropping={dropping(group.name)}
            onRename={rename} onDelete={onDelete} onIcon={onIcon} onColor={onColor} onResetColor={onResetColor}>
            {list(accounts.filter(account => group.members.includes(account.id)), group.name)}
          </GroupCard>
        ))}
        <section className="groups-row groups-row-none" role="group" aria-label={t('settings.groups.noGroup')}
          data-drop-group="" data-drop-target={dropping(null) || undefined}>
          <div className="groups-row-head">
            <span className="groups-icon" aria-hidden="true"><Inbox size={18} /></span>
            <div className="groups-title"><h4>{t('settings.groups.noGroup')}</h4></div>
          </div>
          {list(accounts.filter(account => homeOf(account.id) === null), null)}
        </section>
      </div>
      <div className="sr-only" aria-live="polite">{moved}</div>
      {dragged && createPortal(<div className="groups-drag-preview" aria-hidden="true" style={{ left: drag.drag.x + 12, top: drag.drag.y + 12 }}>
        <AccountAvatar className="groups-member-avatar" color={dragged.color} initial={dragged.initial} image={dragged.image} />
        <span className="groups-member-copy">
          <span className="groups-member-name"><Private kind="name">{dragged.name}</Private></span>
          <span className="groups-meta"><Private kind="email">{dragged.email}</Private></span>
        </span>
      </div>, document.body)}
    </div>
  );
}
