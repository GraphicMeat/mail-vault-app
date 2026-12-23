import { useMemo } from 'react';
import { useT } from '../../i18n';
import { useFieldStore, fieldRowKey } from '../../stores/fieldStore';
import { useMailStore } from '../../stores/mailStore';
import { resolveEmailLocation } from '../../stores/slices/unifiedHelpers';
import { groupByRecipient, groupsByRecipient, recipientOf } from '../../utils/recipientGroups';

// From the saved grouping, not the one on screen: the explorer offers it as a
// choice even after the reader has browsed by something else.
/** What the explorer groups a saved view by: a custom field's value or the recipient, as the word to group a row under. */
export function useViewFieldGroup(def, activeAccountId) {
  const t = useT();
  // Subscribed, not read once — the view store fills this cache while the rows
  // are being shown.
  const fieldSchemas = useFieldStore(s => s.fields);
  const fieldValues = useFieldStore(s => s.byRow);
  const savedGrouping = def?.group || null;
  const recipientFilter = def?.to;
  return useMemo(() => {
    if (groupsByRecipient(savedGrouping)) return { value: savedGrouping, label: t('views.filter.recipient'), valueOf: email => recipientOf(email, recipientFilter) || null };
    const fieldId = savedGrouping?.startsWith('field:') ? savedGrouping.slice('field:'.length) : null;
    if (!fieldId) return null;
    const fieldIn = accountId => (fieldSchemas[accountId] || []).find(field => field.id === fieldId);
    return {
      value: savedGrouping,
      label: fieldIn(activeAccountId)?.name || '',
      valueOf: (email) => {
        const location = resolveEmailLocation(email, useMailStore.getState());
        if (!location) return null;
        const raw = fieldValues[fieldRowKey(location.accountId, location.mailbox, email.uid)]?.[fieldId];
        const field = fieldIn(location.accountId);
        const labelOf = value => field?.options?.find(option => option.id === value)?.label || String(value);
        if (Array.isArray(raw)) return raw.map(labelOf).join(', ') || null;
        if (raw === true) return t('views.tristate.yes');
        if (raw === null || raw === undefined || raw === '' || raw === false) return null;
        return labelOf(raw);
      },
    };
  }, [savedGrouping, recipientFilter, fieldSchemas, fieldValues, activeAccountId, t]);
}

/** A view grouped by recipient: the same rows, each address's together under a heading; null for any other view. */
export function useRecipientGroups(def, rows, shown) {
  const grouping = def?.group;
  const filter = def?.to;
  return useMemo(() => (shown && groupsByRecipient(grouping)
    ? groupByRecipient(rows, { filter, recent: grouping === 'recipient:recent' }) : null),
  [shown, grouping, rows, filter]);
}
