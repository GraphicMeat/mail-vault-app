// Desktop's account groups on the phone (accountGroups.js, the `accountGroups` preference a
// desktop import writes): the switcher and All Inboxes' drawer list the ungrouped accounts, then
// each group under its row. The row is drawn as desktop's `sidebarGroupStyle`: `tinted` (fold
// arrow first, the emoji or glyph in the group's colour), `bubble` (a dot of the group's colour)
// or `trailing` (the fold arrow last). A tap folds the group, kept in `accountGroups`.
import React from 'react';
import { ChevronDown, ChevronRight, Layers } from 'lucide-react';
import { useMobileStore } from '../store.js';
import { groupedAccounts } from '../accountGroups.js';

const STYLES = ['tinted', 'bubble', 'trailing'];

/** Folds or opens the group `name` in the stored `accountGroups`. */
export function toggleGroup(name) {
  const { prefs, setPrefs } = useMobileStore.getState();
  const raw = prefs.accountGroups || {};
  const list = (raw.list || []).map((g) => (g.name === name ? { ...g, collapsed: !g.collapsed } : g));
  return setPrefs({ accountGroups: { ...raw, list } });
}

export function GroupRow({ group, as: Item = 'li' }) {
  const look = useMobileStore((s) => s.prefs.sidebarGroupStyle);
  const style = STYLES.includes(look) ? look : 'tinted';
  const open = !group.collapsed;
  const Chevron = open ? ChevronDown : ChevronRight;
  const arrow = <Chevron size={16} className="mv-group__chevron" aria-hidden="true" />;
  const color = group.color || 'var(--mail-accent)';
  const glyph = group.icon
    ? <span className="mv-group__icon" aria-hidden="true">{group.icon}</span>
    : <Layers size={16} className="mv-group__icon" aria-hidden="true" style={style === 'tinted' ? { color } : undefined} />;
  return (
    <Item className="mv-group-item">
      <button type="button" className={`mv-group mv-group--${style}`} data-mv-group={group.name} aria-expanded={open} onClick={() => toggleGroup(group.name)}>
        {style !== 'trailing' && arrow}
        {glyph}
        {style === 'bubble' && <span className="mv-group__bubble" aria-hidden="true" style={{ backgroundColor: color }} />}
        <span className="mv-group__name" dir="auto">{group.name}</span>
        {style === 'trailing' && arrow}
      </button>
    </Item>
  );
}

/**
 * `accounts` laid out by group: `renderAccount(account)` for each account shown, a `GroupRow`
 * (as `rowAs`) before each group's. A folded group hides its accounts, but never `keepId`'s.
 */
export function GroupedAccounts({ accounts, renderAccount, keepId = null, rowAs = 'li' }) {
  const prefs = useMobileStore((s) => s.prefs);
  return groupedAccounts(accounts, prefs).map((group) => (
    <React.Fragment key={group.name ?? ''}>
      {group.name !== null && <GroupRow group={group} as={rowAs} />}
      {group.accounts.filter((a) => group.name === null || !group.collapsed || a.id === keepId).map(renderAccount)}
    </React.Fragment>
  ));
}
