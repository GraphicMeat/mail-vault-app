// The sidebar's two layout choices, in the order Settings and onboarding list them: how accounts
// show (a list, or a switcher menu) and where the selected account's folders sit (below the
// accounts in one scroll, in their own scrolling section, or under the account itself). Pure, so
// the settings views shared with the phone can import it without a store.
export const SIDEBAR_ACCOUNTS = ['list', 'switcher'];
export const SIDEBAR_FOLDERS = ['shared', 'separate', 'nested', 'pinned', 'smart', 'tabs', 'tree'];

// The single layout choice these replaced, read as the pair that draws the same sidebar.
const LEGACY = {
  stacked: ['list', 'shared'],
  split: ['list', 'separate'],
  switcher: ['switcher', 'separate'],
  nested: ['list', 'nested'],
};

/** Valid accounts and folders, as the store keeps them. A switcher has no account list for
 *  folders to sit under (nested, or the account tree), so they become their own section there. */
export function normalizeSidebarParts(accounts, folders) {
  const sidebarAccounts = SIDEBAR_ACCOUNTS.includes(accounts) ? accounts : 'list';
  let sidebarFolders = SIDEBAR_FOLDERS.includes(folders) ? folders : 'shared';
  if (sidebarAccounts === 'switcher' && (sidebarFolders === 'nested' || sidebarFolders === 'tree')) sidebarFolders = 'separate';
  return { sidebarAccounts, sidebarFolders };
}

/** The pair an old saved `sidebarLayout` stands for; anything else is the default. */
export function legacySidebarLayout(layout) {
  const [sidebarAccounts, sidebarFolders] = LEGACY[layout] || LEGACY.stacked;
  return { sidebarAccounts, sidebarFolders };
}
