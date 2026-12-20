// Settings > Mail preferences > Fields, as a view: the custom fields of one account, what they are
// called, what kind of answer they take, whether every account shares them, their choices, and a
// copy from another account. Desktop's container is FieldsSettings.jsx (the field store, the
// active account); the phone's is src/mobile/settings/Fields.jsx (`mobile.fields.*`).
//
// Props: `accountId` (the account whose fields these are), `accounts` (`[{ id, email }]`, for the
// copy), `fields` (account id -> its fields, the shared ones first), and the callbacks
// `onLoad(accountId)`, `onSave(accountId, field)`, `onDelete(accountId, fieldId)`,
// `onMove(accountId, fieldId, delta)`, `onCopy(fieldIds, accountId)` and `optionUsage(fieldId)`
// (a promise of `{ optionId: count }`). `explainerKey` names the line under the heading (the
// phone's says where it keeps them).
import React, { useEffect, useRef, useState } from 'react';
import { Trash2, Globe, User, ChevronUp, ChevronDown } from 'lucide-react';
import { SettingsCard } from '../../ui/SettingsForm';
import { accountSections } from '../../ui/emailSelectorModel';
import { useT, useViewEnv } from './viewContext';
import './fields.css';

const KINDS = ['select', 'multi_select', 'date', 'checkbox', 'text'];
const GLOBAL = '*';

/// The choices a select or multi-select offers. Ids never change once given
/// out: a message holds the id, so renaming a choice must leave every value
/// exactly where it is.
function OptionEditor({ field, onSave, usageOf }) {
  const t = useT();
  const [label, setLabel] = useState('');
  const [removing, setRemoving] = useState(null);
  const [usage, setUsage] = useState({});
  // The list being edited, not the list this render was handed. The save is a
  // daemon round-trip and blur fires when you move to the next control, so a
  // second edit routinely lands before the store answers — rebuilding from the
  // prop would drop the first one.
  const [options, setOptions] = useState(field.options || []);
  const [known, setKnown] = useState(field.options || []);
  if (field.options !== known) {
    // The store came back (or someone else changed the field): adopt it.
    setKnown(field.options || []);
    setOptions(field.options || []);
  }

  const apply = async (next) => {
    setOptions(next);
    if (await onSave(next) === null) setOptions(current => current === next ? options : current);
  };

  const taken = options.some(option => option.label.toLocaleLowerCase() === label.trim().toLocaleLowerCase());
  const add = (event) => {
    event.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) return;
    if (taken) return;
    setLabel('');
    apply([...options, {
      id: globalThis.crypto?.randomUUID?.() || `option-${Date.now()}-${options.length}`,
      label: trimmed,
      color: '',
    }]);
  };

  const rename = (option, next) => {
    const trimmed = next.trim();
    if (!trimmed || trimmed === option.label) return;
    apply(options.map(item => (item.id === option.id ? { ...item, label: trimmed } : item)));
  };

  const recolour = (option, color) =>
    apply(options.map(item => (item.id === option.id ? { ...item, color } : item)));

  const askToRemove = async (option) => {
    setRemoving(option.id);
    setUsage(await usageOf(field.id));
  };

  return <span className="field-options" data-testid={`field-options-${field.id}`}>
    {options.map(option => <span key={option.id} className="field-option">
      <input data-testid={`option-label-${option.id}`} defaultValue={option.label} maxLength={80}
        aria-label={option.label} onBlur={event => rename(option, event.target.value)} />
      <input type="color" data-testid={`option-color-${option.id}`} value={option.color || '#808080'}
        aria-label={t('fields.optionColor')} onChange={event => recolour(option, event.target.value)} />
      {removing === option.id
        ? <button type="button" data-testid={`option-remove-confirm-${option.id}`}
          onClick={() => { setRemoving(null); apply(options.filter(item => item.id !== option.id)); }}>
          {t('fields.optionRemoveConfirm', { count: usage[option.id] || 0 })}
        </button>
        : <button type="button" data-testid={`option-remove-${option.id}`} onClick={() => askToRemove(option)}
          aria-label={`${t('common.remove')}: ${option.label}`}>×</button>}
    </span>)}
    <form data-testid={`new-option-form-${field.id}`} onSubmit={add}>
      <input data-testid={`new-option-${field.id}`} value={label} maxLength={80}
        placeholder={t('fields.newOption')} aria-label={t('fields.newOption')}
        onChange={event => setLabel(event.target.value)} />
      {label.trim() && <button type="submit" disabled={taken}>{t('settings.accounts.aliases.add')}</button>}
    </form>
  </span>;
}

/// The custom fields of one account: what they are called, what kind of
/// answer they take, and whether every account shares them.
export function FieldsView({ accountId: active, accounts = [], ...props }) {
  const [choice, setChoice] = useState(null);
  const accountId = accounts.find(account => account.id === choice)?.id
    || accounts.find(account => account.id === active)?.id || accounts[0]?.id || active;
  if (!accountId) return null;
  // Switching accounts is local to this page. Discard drafts, pending deletion
  // prompts and copy selections so none can be applied to a different account.
  return <AccountFields key={accountId} {...props} accountId={accountId} accounts={accounts} onAccount={setChoice} />;
}

function AccountFields({
  accountId, onAccount, accounts, accountRows = null, fields = {}, onLoad, onSave, onDelete, onMove, onCopy, optionUsage,
  explainerKey = 'fields.explainer',
}) {
  const t = useT();
  const { AccountPicker } = useViewEnv();
  const [name, setName] = useState('');
  const [kind, setKind] = useState('select');
  const [confirming, setConfirming] = useState(null);
  const [copyFrom, setCopyFrom] = useState('');
  const [picked, setPicked] = useState([]);
  const pending = useRef(new Map());

  useEffect(() => { if (accountId) onLoad(accountId); }, [accountId, onLoad]);
  useEffect(() => { if (copyFrom) onLoad(copyFrom); }, [copyFrom, onLoad]);

  const schema = fields[accountId] || [];
  const others = accounts.filter(account => account.id !== accountId);
  const sourceFields = (fields[copyFrom] || []).filter(field => field.scope !== GLOBAL);

  const add = (event) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setName('');
    onSave(accountId, {
      id: globalThis.crypto?.randomUUID?.() || `field-${Date.now()}`,
      scope: accountId,
      name: trimmed,
      kind,
      options: [],
      position: schema.length,
    });
  };

  // A blur may save a name just before the next button changes options or
  // scope. Keep the latest full definition while the store is refreshing.
  const edit = async (field, patch) => {
    const next = { ...(pending.current.get(field.id) || field), ...patch };
    pending.current.set(field.id, next);
    try {
      return await onSave(accountId, next);
    } finally {
      if (pending.current.get(field.id) === next) pending.current.delete(field.id);
    }
  };

  const rename = async (field, input) => {
    const name = input.value.trim() || field.name;
    input.value = name;
    if (name === field.name) return;
    const saved = await edit(field, { name });
    if (saved === null && input.value === name) input.value = field.name;
  };

  const toggleScope = field => edit(field, { scope: field.scope === GLOBAL ? accountId : GLOBAL });

  /// Where a field sits inside its own scope. The list renders the global
  /// fields before the account's own, so a button at the end of a group would
  /// otherwise ask for a move across that line — which the daemon refuses
  /// anyway, silently.
  const placeInScope = (field) => {
    const group = schema.filter(item => item.scope === field.scope);
    return [group.findIndex(item => item.id === field.id), group.length];
  };
  const canMoveUp = field => placeInScope(field)[0] > 0;
  const canMoveDown = (field) => {
    const [at, size] = placeInScope(field);
    return at >= 0 && at < size - 1;
  };

  return <SettingsCard className="fields-settings" aria-label={t('fields.section')}>
    <div className="sidebar-section-heading"><h2>{t('fields.section')}</h2></div>
    <p className="text-xs text-mail-text-muted">{t(explainerKey)}</p>

    {accounts.length > 1 && <div className="fields-account">
      <AccountPicker testId="fields-account" ariaLabel={t('settings.storage.account')} value={accountId}
        sections={accountRows || accountSections(accounts)} onChange={onAccount} />
    </div>}

    <ul className="fields-list">
      {schema.map(field => <li key={field.id} className="fields-row" data-testid={`field-row-${field.id}`}>
        <input key={field.name} className="fields-row-name" defaultValue={field.name}
          maxLength={80} aria-label={t('fields.rename', { name: field.name })}
          onBlur={event => rename(field, event.currentTarget)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || !['Escape', 'Enter'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.key === 'Escape') event.currentTarget.value = field.name;
            event.currentTarget.blur();
          }} />
        <span className="fields-row-kind">{t(`fields.kind.${field.kind}`)}</span>
        <button type="button" data-testid={`field-move-up-${field.id}`} aria-label={t('fields.moveUp')}
          disabled={!canMoveUp(field)} onClick={() => onMove(accountId, field.id, -1)}>
          <ChevronUp size={12} />
        </button>
        <button type="button" data-testid={`field-move-down-${field.id}`} aria-label={t('fields.moveDown')}
          disabled={!canMoveDown(field)} onClick={() => onMove(accountId, field.id, 1)}>
          <ChevronDown size={12} />
        </button>
        <button type="button" data-testid={`field-scope-${field.id}`} onClick={() => toggleScope(field)}
          title={t(field.scope === GLOBAL ? 'fields.scope.makeAccount' : 'fields.scope.makeGlobal')}>
          {field.scope === GLOBAL ? <Globe size={12} /> : <User size={12} />}
          {t(field.scope === GLOBAL ? 'fields.scope.global' : 'fields.scope.account')}
        </button>
        {confirming === field.id
          ? <button type="button" data-testid={`field-delete-confirm-${field.id}`}
            onClick={() => { setConfirming(null); onDelete(accountId, field.id); }}>
            {t('fields.deleteConfirm')}
          </button>
          : <button type="button" data-testid={`field-delete-${field.id}`} onClick={() => setConfirming(field.id)}
            title={t('common.delete')} aria-label={`${t('common.delete')}: ${field.name}`}>
            <Trash2 size={12} />
          </button>}
        {(field.kind === 'select' || field.kind === 'multi_select')
          && <OptionEditor field={field} onSave={options => edit(field, { options })} usageOf={optionUsage} />}
      </li>)}
    </ul>

    <form className="fields-add" data-testid="new-field-form" onSubmit={add}>
      <input data-testid="new-field-name" value={name} maxLength={80} placeholder={t('fields.newName')}
        aria-label={t('fields.newName')} onChange={event => setName(event.target.value)} />
      <select data-testid="new-field-kind" value={kind} aria-label={t('fields.newKind')}
        onChange={event => setKind(event.target.value)}>
        {KINDS.map(option => <option key={option} value={option}>{t(`fields.kind.${option}`)}</option>)}
      </select>
      <button type="submit" disabled={!name.trim()}>{t('fields.add')}</button>
    </form>

    {others.length > 0 && <div className="fields-copy">
      <AccountPicker testId="copy-from-account" ariaLabel={t('fields.copyFrom')} value={copyFrom}
        placeholder={t('fields.copyFrom')} sections={accountRows
          ? accountRows.map(s => ({ ...s, items: s.items.filter(i => i.value !== accountId) })).filter(s => s.items.length)
          : accountSections(others)}
        onChange={id => { setCopyFrom(id); setPicked([]); }} />
      {sourceFields.map(field => <label key={field.id}>
        <input type="checkbox" data-testid={`copy-field-${field.id}`} checked={picked.includes(field.id)}
          onChange={event => setPicked(current => (event.target.checked
            ? [...current, field.id]
            : current.filter(id => id !== field.id)))} />
        {field.name}
      </label>)}
      {sourceFields.length > 0 && <button type="button" data-testid="copy-fields-run"
        disabled={!picked.length}
        onClick={() => { onCopy(picked, accountId); setPicked([]); }}>
        {t('fields.copyRun')}
      </button>}
    </div>}
  </SettingsCard>;
}
