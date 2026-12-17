import { NavigationList, NavigationItem } from '../components/ui/primitives.js';
// The account switcher: a bottom sheet (no heading; the sheet keeps its name) listing, with two
// or more accounts, All Inboxes first
// (every inbox as one list, with their unread count), then every account with its inbox unread
// count, the open one marked as the sidebar marks it (the accent tint, no check mark), plus "Add
// account". Its rows (`AccountRow`, `AllInboxesRow`) are the drawer's account list too
// (FolderDrawer.jsx, drawer/AccountSection.jsx): avatar, name over address, the unread count as a
// badge at the row's end, the same distance from the edge on every row. Removing an account lives
// in Settings > the account, not here. An account whose provider sign-in lapsed (`needsAuth`)
// offers "Sign in again"; the issue row above the message list says the same (issues/IssueRow.jsx),
// and an avatar of an account with an issue wears a warning dot. `AllInboxesIcon` (icons.jsx,
// re-exported here) is the All Inboxes glyph. Add account's plus is an icon.
import React from 'react';
import Sheet from './Sheet.jsx';
import { useT } from './i18n.js';
import { accountColor } from './accountColor.js';
import { Button } from '../components/ui/Button.jsx';
import { AllInboxesIcon, PlusIcon } from './icons.jsx';
import { GroupedAccounts } from './drawer/AccountGroups.jsx';
import { AccountAvatar } from '../components/ui/AccountAvatar.jsx';
import { useAccountImage } from './accountImages.js';

export { AllInboxesIcon };

/** The avatar letter: the display name's first letter, else the address's. */
export function initialOf(account) {
  const source = (account?.displayName || account?.email || '?').trim();
  return (Array.from(source)[0] || '?').toUpperCase();
}

/**
 * The avatar shows the account's picture (accountImages.js: its own, else its Gravatar), else wears
 * the account's colour (accountColor.js): the desktop's for an import, else the
 * one hashed from its address, so it matches the account's row dot in All Inboxes. `issue` adds
 * the warning dot of an account that needs the user (issues/accountIssues.js).
 */
export function Avatar({ account, small = false, issue = false }) {
  const image = useAccountImage(account);
  return (
    <AccountAvatar className={small ? 'mv-avatar mv-avatar--small' : 'mv-avatar'} color={accountColor(account)} initial={initialOf(account)}
      image={image} aria-hidden="true">
      {issue && <span className="mv-avatar__dot" />}
    </AccountAvatar>
  );
}

/** Whether the account needs the user: a lapsed sign-in, a lost password or a refused one. */
export const hasIssue = (account) => Boolean(account?.needsAuth || account?.authRefused);

/** An account's unread count as a badge at the row's end, or nothing at zero. */
function Badge({ unread }) {
  const t = useT();
  return unread > 0 ? <span className="mv-badge" aria-label={t('mobile.unreadCount', { count: unread })}>{unread}</span> : null;
}

/**
 * One account's row, in the switcher and the drawer: avatar, name over address, unread badge.
 * `as`: the item element (`li` in a list, `div` in the drawer's section). `attrs`: the button's test
 * hooks and name. `trailing`: what ends the row after the button (the drawer's fold arrow).
 */
export function AccountRow({ account, active, unread, onSelect, onReauth, reauthBusy, as: Item = 'li', attrs = null, trailing = null }) {
  const t = useT();
  const name = account.displayName && account.displayName !== account.email ? account.displayName : null;
  return (
    <Item className="mv-acct">
      <button
        type="button"
        className="mv-acct__main"
        aria-current={active ? 'true' : undefined}
        {...attrs}
        onClick={() => onSelect(account.id)}
      >
        <Avatar account={account} issue={hasIssue(account)} />
        <span className="mv-acct__text">
          {name && <span className="mv-acct__name" dir="auto">{name}</span>}
          <span className={name ? 'mv-acct__email mv-acct__email--sub' : 'mv-acct__email'} dir="auto">{account.email}</span>
        </span>
        <Badge unread={unread} />
      </button>
      {account.needsAuth && account.oauth !== false && onReauth && (
        <Button variant="link" size="touch" className="flex-none font-semibold" data-mv-reauth="row" disabled={reauthBusy} onClick={() => onReauth(account.id)}>
          {t('mobile.reauth.action')}
        </Button>
      )}
      {trailing}
    </Item>
  );
}

/** All Inboxes, above the accounts, in the switcher and the drawer. `attrs`: the button's test hooks. */
export function AllInboxesRow({ as: Item = 'li', unread, active, onSelect, attrs = { 'data-mv-all-inboxes': '' } }) {
  const t = useT();
  return (
    <Item className="mv-acct mv-acct--all">
      <button type="button" className="mv-acct__main" {...attrs} aria-current={active ? 'true' : undefined} onClick={onSelect}>
        <span className="mv-avatar mv-avatar--all" aria-hidden="true"><AllInboxesIcon /></span>
        <span className="mv-acct__text"><span className="mv-acct__email">{t('sidebar.allInboxes')}</span></span>
        <Badge unread={unread} />
      </button>
    </Item>
  );
}

/** Add account, under the accounts: in the switcher and the drawer. */
export function AddAccountRow({ onAdd, attrs = null }) {
  const t = useT();
  return (
    <button type="button" className="mv-sheet__add" {...attrs} onClick={onAdd}>
      <span className="mv-avatar mv-avatar--add" aria-hidden="true"><PlusIcon /></span>
      {t('sidebar.addAccount')}
    </button>
  );
}

export default function AccountSwitcher({ accounts, activeAccountId, unread, onSelect, onAdd, onReauth, reauthBusy = false, onClose, allInboxes = null, allInboxesActive = false, onAllInboxes, onOpenGroup = null, activeGroup = null }) {
  const t = useT();
  return (
    <Sheet kind="sheet" label={t('mobile.switcher.title')} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <NavigationList className="mv-acct-list" aria-label={t('mobile.switcher.title')}>
        {allInboxes && onAllInboxes && (
          <AllInboxesRow as={NavigationItem} unread={allInboxes.unread} active={allInboxesActive} onSelect={onAllInboxes} />
        )}
        <GroupedAccounts rowAs={NavigationItem} accounts={accounts} unread={unread} onOpenGroup={onOpenGroup} activeGroup={activeGroup} renderAccount={(a) => (
          <AccountRow as={NavigationItem}
            key={a.id}
            account={a}
            active={!(allInboxes && allInboxesActive) && a.id === activeAccountId}
            unread={unread[a.id] || 0}
            onSelect={onSelect}
            onReauth={onReauth}
            reauthBusy={reauthBusy}
          />
        )} />
      </NavigationList>
      <AddAccountRow onAdd={onAdd} />
    </Sheet>
  );
}
