// Vault-only (local) folder check, shared by the stores and the workflows.

/**
 * Is `path` one of `accountId`'s vault-only folders? No server holds one, so
 * every workflow that would ask a server about it asks this first.
 * `localFolders` is the store's `{ [accountId]: [{ name, dir, ... }] }`.
 *
 * By display name (the sidebar's rows) OR directory: a search or saved-view
 * hit from one names its folder by the vault directory, since the daemon only
 * knows the server's names. The daemon maps both to the same directory.
 */
export function isLocalMailbox(localFolders, accountId, path) {
  return !!path && !!localFolders?.[accountId]?.some(f => f.name === path || f.dir === path);
}

/**
 * The name the list header gives a local folder of the account on screen:
 * its key's last level (an Outlook / Thunderbird import tree is keyed
 * `Root/Sub/Sub`, and a root may hold a "." of its own). Null for any other
 * folder. `state` is the account store's.
 */
export function localFolderLeaf(state, path) {
  return isLocalMailbox(state?.localFolders, state?.activeAccountId, path) ? String(path).split('/').pop() : null;
}
