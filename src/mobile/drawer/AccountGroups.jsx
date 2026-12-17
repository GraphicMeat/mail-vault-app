// Desktop's account groups on the phone (accountGroups.js, the `accountGroups` preference a
// desktop import writes): the switcher and All Inboxes' drawer list the ungrouped accounts, then
// each group under its row. The row is drawn as desktop's `sidebarGroupStyle`: `tinted` (fold
// arrow first, the emoji or glyph in the group's colour), `bubble` (a dot of the group's colour)
// or `trailing` (the fold arrow last). With `onOpen` (desktop's group row) a tap on the group opens
// its inbox (store `selectGroup`) and its arrow folds it; without, a tap folds it. The fold is kept
// in `accountGroups`.
import React from 'react';
import { Layers } from 'lucide-react';
import { FoldGlyph, PHONE_FOLD_SIZE } from '../../components/sidebar/FoldGlyph.jsx';
import { useMobileStore } from '../store.js';
import { groupedAccounts } from '../accountGroups.js';
import { sectionAccounts } from '../../utils/sidebarSelection.js';
import { useT } from '../i18n.js';

const STYLES = ['tinted', 'bubble', 'trailing'];

/** Folds or opens the group `name` in the stored `accountGroups`. */
export function toggleGroup(name) {
  const { prefs, setPrefs } = useMobileStore.getState();
  const raw = prefs.accountGroups || {};
  const list = (raw.list || []).map((g) => (g.name === name ? { ...g, collapsed: !g.collapsed } : g));
  return setPrefs({ accountGroups: { ...raw, list } });
}

export function GroupRow({ group, as: Item = 'li', onOpen = null, active = false, unread = 0 }) {
  const t = useT();
  const look = useMobileStore((s) => s.prefs.sidebarGroupStyle);
  const style = STYLES.includes(look) ? look : 'tinted';
  const open = !group.collapsed;
  const arrow = <FoldGlyph folded={!open} size={PHONE_FOLD_SIZE} className="mv-group__chevron" />;
  const color = group.color || 'var(--mail-accent)';
  const glyph = group.icon
    ? <span className="mv-group__icon" aria-hidden="true">{group.icon}</span>
    : <Layers size={16} className="mv-group__icon" aria-hidden="true" style={style === 'tinted' ? { color } : undefined} />;
  const face = (
    <>
      {glyph}
      {style === 'bubble' && <span className="mv-group__bubble" aria-hidden="true" style={{ backgroundColor: color }} />}
      <span className="mv-group__name" dir="auto">{group.name}</span>
      {unread > 0 && <span className="mv-badge mv-group__count" data-mv-group-unread={group.name} aria-label={t('mobile.unreadCount', { count: unread })}>{unread}</span>}
    </>
  );
  if (!onOpen) {
    return (
      <Item className="mv-group-item">
        <button type="button" className={`mv-group mv-group--${style}`} data-mv-group={group.name} aria-expanded={open} onClick={() => toggleGroup(group.name)}>
          {style !== 'trailing' && arrow}
          {face}
          {style === 'trailing' && arrow}
        </button>
      </Item>
    );
  }
  // Desktop's row: the group opens its inbox, its own arrow folds it.
  const fold = (
    <button type="button" className="mv-group__fold" data-mv-group-fold={group.name} aria-expanded={open}
      aria-label={t(open ? 'sidebar.groupCollapse' : 'sidebar.groupExpand', { name: group.name })} onClick={() => toggleGroup(group.name)}>
      {arrow}
    </button>
  );
  return (
    <Item className={`mv-group-item mv-group-item--split${active ? ' mv-group-item--active' : ''}`}>
      {style !== 'trailing' && fold}
      <button type="button" className={`mv-group mv-group--${style}`} data-mv-group={group.name} aria-current={active ? 'true' : undefined}
        aria-label={t('sidebar.groupInbox', { name: group.name })} onClick={() => onOpen(group.name)}>
        {face}
      </button>
      {style === 'trailing' && fold}
    </Item>
  );
}

/**
 * `accounts` laid out by group: `renderAccount(account)` for each account shown, a `GroupRow`
 * (as `rowAs`) before each group's, with its accounts' `unread` (desktop's group count). A folded
 * group hides all its accounts, as desktop's (utils/sidebarSelection.js `sectionAccounts`).
 */
export function GroupedAccounts({ accounts, renderAccount, rowAs = 'li', onOpenGroup = null, activeGroup = null, unread = {} }) {
  const prefs = useMobileStore((s) => s.prefs);
  return groupedAccounts(accounts, prefs).map((group) => (
    <React.Fragment key={group.name ?? ''}>
      {group.name !== null && <GroupRow group={group} as={rowAs} onOpen={onOpenGroup} active={activeGroup === group.name}
        unread={group.accounts.reduce((n, a) => n + (unread?.[a.id] || 0), 0)} />}
      {sectionAccounts(group, group.collapsed).map(renderAccount)}
    </React.Fragment>
  ));
}
