// What the sidebar marks as selected, and which account rows it draws. One rule for
// Sidebar.jsx, useAccountGroupNav and SidebarViews; pure, fed from the stores.
//
// Desktop is the truth:
// - A full page over the mail (Insights, Notes to Self, Contacts: `mailHidden`) marks nothing.
// - An open saved view marks the view only: no account, group, All Inboxes or folder beside it.
// - All Inboxes (`unified`, no `group`) marks its row; a group's inbox marks the group's row.
// - Otherwise the account in front is marked, and its open folder in its own folder list.
// - Every account row, group row and All Inboxes stay drawn whatever is selected: selection only
//   moves the mark (no row comes or goes on a tap).

/**
 * `{ allInboxes, group, accountId, folder, view }`: what is marked. `folder` is the open folder of
 * the account in front (`accountId` of the state, also while a unified list is open: desktop's
 * folder block keeps it), null under a view or a full page.
 */
export function sidebarSelection({ unified = false, group = null, accountId = null, mailbox = null, viewId = null, mailHidden = false } = {}) {
  const mailShown = !viewId && !mailHidden;
  return {
    allInboxes: Boolean(unified && !group && mailShown),
    group: unified && mailShown ? group || null : null,
    accountId: !unified && mailShown ? accountId ?? null : null,
    folder: mailShown ? mailbox ?? null : null,
    view: mailHidden ? null : viewId ?? null,
  };
}

/** Whether the folder `path` of account `accountId` is marked: only under its own account, never in a unified list. */
export function folderMarked(selection, accountId, path) {
  return selection.accountId != null && selection.accountId === accountId && selection.folder === path;
}

/** All Inboxes has a row once two accounts are shown, unless Customize Sidebar hides it. */
export function showAllInboxesRow(accountCount, hidden = {}) {
  return accountCount >= 2 && hidden?.allInboxes !== true;
}

/**
 * What the app opens at launch, desktop and phone alike: `{ allInboxes: true }`,
 * or `{ accountId }` for `fallback` (the account the caller would open on its own).
 * `shownCount` is the accounts the sidebar shows; `hidden` is Customize Sidebar's.
 */
export function launchTarget(shownCount, hidden, fallback) {
  return { allInboxes: showAllInboxesRow(shownCount, hidden), accountId: fallback };
}
