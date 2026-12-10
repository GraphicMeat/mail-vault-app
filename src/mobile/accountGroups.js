// The desktop's account groups on the phone (the `accountGroups` preference, written by a desktop
// import: engine transfer.rs `apply_groups`). `groupedAccounts` lays the accounts out the way the
// desktop sidebar does: ungrouped first, then each group in the desktop's order, each with its
// colour, emoji and fold. Pure, for the switcher and the drawer.

/** `{ list, members }` from the preference, anything else read as no group. */
export function readAccountGroups(prefs) {
  const raw = prefs?.accountGroups;
  const list = Array.isArray(raw?.list) ? raw.list.filter((g) => g && typeof g.name === 'string' && g.name.trim()) : [];
  const members = raw?.members && typeof raw.members === 'object' && !Array.isArray(raw.members) ? raw.members : {};
  return { list, members };
}

/**
 * `[{ name: null, accounts }, { name, color, icon, collapsed, accounts }, ...]`: the accounts with
 * no group (or a group the list lacks) first, then every group of the list that has an account,
 * in the list's order; accounts keep the order they come in. A group is matched by name, any case.
 * `withEmpty` keeps the groups with no account too.
 */
export function groupedAccounts(accounts, prefs, { withEmpty = false } = {}) {
  const { list, members } = readAccountGroups(prefs);
  const byKey = new Map(list.map((g) => [g.name.toLocaleLowerCase(), { name: g.name, color: g.color || null, icon: g.icon || null, collapsed: !!g.collapsed, accounts: [] }]));
  const ungrouped = { name: null, accounts: [] };
  for (const account of accounts || []) {
    const name = members[account?.id];
    const group = typeof name === 'string' ? byKey.get(name.toLocaleLowerCase()) : null;
    (group || ungrouped).accounts.push(account);
  }
  const groups = [...byKey.values()].filter((g) => withEmpty || g.accounts.length);
  return [...(ungrouped.accounts.length || !groups.length ? [ungrouped] : []), ...groups];
}
