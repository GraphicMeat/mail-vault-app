// Settings > Accounts > Groups as a view: one row per group with its icon (any emoji), name
// (renamed in place), colour (a preset, the colour well, or a pasted hex code), the accounts that
// belong to it and Delete, and a "New group" row. The app feeds the rows and writes every change
// (desktop: GroupsSettings.jsx from the settings store); the view holds only what is being typed.
//
// `groups`: `[{ name, count, unread, members: [accountId], color, customColor, icon }]`;
// `accounts`: `[{ id, name, initial, color }]`; `colors`: the preset swatches.
// `onRename(old, new)` answers 'ok', 'exists' (the name is taken) or 'invalid'; `onCreate(name)`
// answers 'ok', 'exists', 'limit' (no room for another group) or 'invalid'; `onDelete(name)` is asked for by the app (it confirms first);
// `onIcon(name, emoji | null)`, `onColor(name, hex)`, `onResetColor(name)` and
// `onToggleMember(name, accountId, member)` change one group. `maskIcons` hides every emoji
// (privacy mode).
import React, { useEffect, useState } from 'react';
import { Check, Plus, Smile, Trash2 } from 'lucide-react';
import { Button } from '../../ui/Button';
import { ColorSwatches } from './ColorSwatches';
import { ColorField } from './ColorField';
import { EmojiPicker } from './EmojiPicker';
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

function GroupRow({ group, accounts, colors, maskIcons, onRename, onDelete, onIcon, onColor, onResetColor, onToggleMember }) {
  const t = useT();
  const { Private, privateAttr: pa } = useViewEnv();
  const [text, setText] = useState(group.name);
  const [error, setError] = useState(null);
  const [picking, setPicking] = useState(false);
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
    <section className="groups-row" role="group" aria-label={shown}>
      <div className="groups-row-head">
        <button type="button" className="groups-icon" aria-label={t('settings.groups.changeIcon') + ': ' + shown}
          aria-expanded={picking} style={{ backgroundColor: `color-mix(in srgb, ${group.color} 22%, transparent)` }}
          onClick={() => setPicking(open => !open)}>
          {group.icon && !maskIcons ? group.icon : <Smile size={18} aria-hidden="true" />}
        </button>
        <div className="groups-title">
          <NameField label={`${t('settings.groups.name')}: ${shown}`} value={text} onChange={value => { setText(value); setError(null); }}
            onCommit={commit} onCancel={() => { setText(group.name); setError(null); }} error={error} />
          <span className="groups-meta">{t('settings.groups.summary', { count: group.count, unread: group.unread })}</span>
        </div>
        <Button variant="secondary" size="sm" aria-label={`${t('settings.groups.deleteGroup')} ${shown}`} onClick={() => onDelete(group.name)}>
          <Trash2 size={14} aria-hidden="true" />{t('common.delete')}
        </Button>
      </div>
      {picking && <EmojiPicker onPick={pick} onClear={() => pick(null)} onClose={() => setPicking(false)} />}
      <div className="groups-colors">
        <ColorSwatches label={t('settings.accounts.groupColor')} colors={colors} color={group.color}
          onColor={color => onColor(group.name, color)}
          onReset={group.customColor ? () => onResetColor(group.name) : undefined} />
        <ColorField value={group.color} onCommit={color => onColor(group.name, color)}
          colorLabel={`${t('settings.groups.pickColor')}: ${shown}`} hexLabel={`${t('settings.groups.hexColor')}: ${shown}`} />
      </div>
      <div className="groups-members" role="group" aria-label={`${t('settings.groups.members')}: ${shown}`}>
        {accounts.map(account => {
          const member = group.members.includes(account.id);
          return <button key={account.id} type="button" className="groups-member" aria-pressed={member}
            onClick={() => onToggleMember(group.name, account.id, !member)}>
            <AccountAvatar className="groups-member-avatar" aria-hidden="true" color={account.color} initial={account.initial} image={account.image} />
            <Private kind="name">{account.name}</Private>
            {member && <Check size={12} aria-hidden="true" />}
          </button>;
        })}
      </div>
    </section>
  );
}

export function GroupsView({ groups, accounts, colors, maskIcons = false, onRename, onCreate, onDelete, onIcon, onColor, onResetColor, onToggleMember }) {
  const t = useT();
  const [draft, setDraft] = useState(null);
  const [draftError, setDraftError] = useState(null);
  const closeDraft = () => { setDraft(null); setDraftError(null); };
  const commitDraft = () => {
    const name = (draft || '').trim();
    if (!name) { closeDraft(); return; }
    const result = onCreate(name);
    if (result === 'ok') closeDraft();
    else setDraftError(t(result === 'limit' ? 'settings.groups.limit' : 'settings.groups.nameExists'));
  };
  return (
    <div className="groups-settings">
      <p className="groups-intro">{t('settings.groups.intro')}</p>
      {groups.length === 0 && draft === null && <p className="groups-empty">{t('settings.groups.empty')}</p>}
      {groups.map(group => (
        <GroupRow key={group.name.toLocaleLowerCase()} group={group} accounts={accounts} colors={colors} maskIcons={maskIcons}
          onRename={onRename} onDelete={onDelete} onIcon={onIcon} onColor={onColor} onResetColor={onResetColor} onToggleMember={onToggleMember} />
      ))}
      {draft !== null && <section className="groups-row groups-row-draft">
        <NameField label={t('settings.groups.name')} value={draft} autoFocus
          onChange={value => { setDraft(value); setDraftError(null); }} onCommit={commitDraft} onCancel={closeDraft} error={draftError} />
      </section>}
      <div className="groups-new">
        <Button variant="secondary" size="sm" onClick={() => setDraft('')}><Plus size={14} aria-hidden="true" />{t('settings.groups.newGroup')}</Button>
      </div>
    </div>
  );
}
