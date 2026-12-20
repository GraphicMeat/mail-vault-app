import React from 'react';
import { useMailStore } from '../../stores/mailStore';
import { useFieldStore } from '../../stores/fieldStore';
import { useT } from '../../i18n/index.js';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { SettingsViewProvider } from './views/viewContext';
import { EmailSelector, useAccountSections } from '../ui/EmailSelector';
import { FieldsView } from './views/FieldsView';

/// The custom fields of the selected account: desktop's container of the shared
/// view (views/FieldsView.jsx), over the field store. The view needs only the
/// translator and the privacy mask, so it gets those two (DesktopViewEnv would
/// also bring the date formatters and the language, which it never reads).
const NO_ACCOUNTS = [];

export function FieldsSettings() {
  const t = useT();
  const privateAttr = usePrivateAttr();
  const accountId = useMailStore(state => state.activeAccountId);
  const accounts = useMailStore(state => state.accounts) || NO_ACCOUNTS;
  // Copy-from rows in the sidebar's order, groups and colours.
  const accountRows = useAccountSections(accounts);
  const fields = useFieldStore(state => state.fields);
  const loadFields = useFieldStore(state => state.loadFields);
  const saveField = useFieldStore(state => state.saveField);
  const deleteField = useFieldStore(state => state.deleteField);
  const moveField = useFieldStore(state => state.moveField);
  const copyFields = useFieldStore(state => state.copyFields);
  const optionUsage = useFieldStore(state => state.optionUsage);
  const [failed, setFailed] = React.useState(false);
  const load = React.useCallback(id => loadFields(id).catch(() => setFailed(true)), [loadFields]);
  const change = async (id, action) => {
    try {
      const saved = await action();
      setFailed(false);
      return saved;
    } catch {
      setFailed(true);
      await load(id);
      return null;
    }
  };
  return <SettingsViewProvider t={t} privateAttr={privateAttr} AccountPicker={EmailSelector}>
    <FieldsView accountId={accountId} accounts={accounts} accountRows={accountRows} fields={fields} onLoad={load}
      explainerKey={import.meta.env.ARIA_PHONE ? 'mobile.fields.explainer' : 'fields.explainer'}
      onSave={(id, field) => change(id, () => saveField(id, field))}
      onDelete={(id, key) => change(id, () => deleteField(id, key))}
      onMove={(id, key, delta) => change(id, () => moveField(id, key, delta))}
      onCopy={(keys, id) => change(id, () => copyFields(keys, id))} optionUsage={optionUsage} />
    {failed && <p role="alert" className="text-mail-danger">{t('mobile.settings.saveFailed')}</p>}
  </SettingsViewProvider>;
}
