import { hasValidCredentials } from './authUtils.js';
import { accountsInScope } from './accountGroups.js';
import { getAccountCacheMailboxes } from './cacheManager.js';
import { mailboxDescendants, SUBTREE_PREFIX, isLocalMailbox } from './workflows/mailboxTree.js';
import { compareNames } from '../utils/collation.js';
import { SPECIAL_USE_MAP, _resolveMailboxPath, flattenMailboxes } from '../stores/slices/unifiedHelpers.js';

// Selectable folders for a server-side all-folders search. Container-only
// mailboxes cannot be SELECTed, and duplicate paths can appear in nested trees.
export function serverSearchTargets(mailboxes) {
  const paths = [];
  const seen = new Set();
  for (const box of flattenMailboxes(mailboxes)) {
    if (box.noselect || !box.path || seen.has(box.path)) continue;
    seen.add(box.path);
    paths.push(box.path);
  }
  paths.sort((a, b) => (/^inbox$/i.test(a) ? -1 : 0) - (/^inbox$/i.test(b) ? -1 : 0));
  return paths;
}

function currentMailbox(mail) {
  if (mail?.unifiedInbox) return mail.unifiedFolder || 'INBOX';
  if (mail?.activeMailbox && mail.activeMailbox !== 'UNIFIED') return mail.activeMailbox;
  return mail?.unifiedFolder || 'INBOX';
}

function resolveMailbox(mailboxes, folder) {
  return _resolveMailboxPath(mailboxes, folder || 'INBOX');
}

function selectableExplicitPath(mailboxes, folder) {
  const path = resolveMailbox(mailboxes, folder);
  const flat = flattenMailboxes(mailboxes);
  if (flat.some(box => box.path === path && box.noselect)) return [];
  return [path];
}

export function resolveServerScope(_account, tree, mail, folder) {
  const scope = folder || 'current';
  if (scope === 'all') {
    const all = serverSearchTargets(tree);
    // An account whose folders are not listed yet still has an inbox.
    return all.length ? all : ['INBOX'];
  }

  if (String(scope).startsWith(SUBTREE_PREFIX)) {
    const root = resolveMailbox(tree, String(scope).slice(SUBTREE_PREFIX.length));
    const branch = new Set(mailboxDescendants(root, flattenMailboxes(tree)));
    return serverSearchTargets(tree).filter(path => branch.has(path));
  }

  const selected = scope === 'current' ? currentMailbox(mail) : scope;
  return selectableExplicitPath(tree, selected);
}

export function resolveLocalScope(tree, mail, folder) {
  const scope = folder || 'current';
  if (scope === 'all') return null;

  if (String(scope).startsWith(SUBTREE_PREFIX)) {
    const root = resolveMailbox(tree, String(scope).slice(SUBTREE_PREFIX.length));
    return mailboxDescendants(root, flattenMailboxes(tree));
  }

  const selected = scope === 'current' ? currentMailbox(mail) : scope;
  return [resolveMailbox(tree, selected)];
}

// An account's folder list: the store's own for the open account; for another, the one its last visit
// left, else the saved one All inboxes read (`accountMailboxes`).
function treeOf(accountId, mail) {
  if (accountId === mail?.activeAccountId && mail.mailboxes?.length) return mail.mailboxes;
  const visited = getAccountCacheMailboxes(accountId);
  return (visited?.length ? visited : mail?.accountMailboxes?.[accountId]) || [];
}

// The accounts a search reads: in the unified view all it shows, else the open one.
function searchedAccounts(mail, settings) {
  return accountsInScope(mail.accounts, { ...settings, group: mail.unifiedInbox ? mail.unifiedGroup ?? null : null })
    .filter(account => mail.unifiedInbox || account.id === mail.activeAccountId);
}

export const searchTrees = (mail, settings) => (mail.unifiedInbox
  ? searchedAccounts(mail, settings).map(account => treeOf(account.id, mail))
  : [mail.mailboxes ?? []]);

// The folders the Filters panel offers besides the open one ("current"): the open account's own, and
// in the unified view the shared ones by role (each account's own Sent is one "Sent"), then every
// other folder of the accounts it shows, once per name.
export function searchFolders(mail, settings) {
  const trees = searchTrees(mail, settings);
  if (!mail.unifiedInbox) return serverSearchTargets(trees[0]).filter(path => path !== mail.activeMailbox);
  const roles = ['INBOX', ...Object.keys(SPECIAL_USE_MAP)];
  const own = new Map();
  for (const tree of trees) {
    const shared = new Set(roles.map(role => resolveMailbox(tree, role).toLowerCase()));
    for (const path of serverSearchTargets(tree)) {
      const key = path.toLowerCase();
      if (!shared.has(key) && !own.has(key)) own.set(key, path);
    }
  }
  return [...roles.filter(role => role !== currentMailbox(mail)), ...[...own.values()].sort(compareNames)];
}

// The folders a search's typeahead reads senders from: the ones the search
// itself reads (none is every folder).
export function suggestionMailboxes(mail, folder) {
  const trees = mail?.unifiedInbox && mail.accounts ? searchTrees(mail, {}) : [mail?.mailboxes ?? []];
  return [...new Set(trees.flatMap(tree => resolveLocalScope(tree, mail, folder) ?? []))];
}

export async function mailboxTreeFor(accountId, mail) {
  return treeOf(accountId, mail);
}

// Whether `tree` holds the folder picked. A list not read yet cannot say no.
function hasFolder(tree, folder) {
  const flat = flattenMailboxes(tree);
  if (!flat.length || folder === 'current' || folder === 'all') return true;
  const path = resolveMailbox(tree, folder.startsWith(SUBTREE_PREFIX) ? folder.slice(SUBTREE_PREFIX.length) : folder);
  return path === 'INBOX' || flat.some(box => box.path === path);
}

export async function buildSearchTargets(mail, settings, searchFilters) {
  const folder = searchFilters?.folder || 'current';
  const accounts = searchedAccounts(mail, settings)
    .filter(account => !mail.unifiedInbox || hasFolder(treeOf(account.id, mail), String(folder)));

  return Promise.all(accounts.map(async account => {
    const tree = await mailboxTreeFor(account.id, mail);
    const serverMailboxes = resolveServerScope(account, tree, mail, folder);
    const canSearchServer = searchFilters?.location !== 'local'
      && hasValidCredentials(account);
    return {
      accountId: account.id,
      account: canSearchServer ? account : null,
      localMailboxes: resolveLocalScope(tree, mail, folder),
      // The account's local folders by display name too: the daemon names a
      // hit by the known mailbox its vault dir belongs to, and a local folder
      // left out would come back under its dir, not the name its list uses.
      knownMailboxes: [...serverSearchTargets(tree), ...(mail.localFolders?.[account.id] || []).map(f => f.name)],
      // A vault-only folder is on no server: the local lane is its whole search.
      serverMailboxes: canSearchServer
        ? serverMailboxes.filter(path => !isLocalMailbox(mail.localFolders, account.id, path))
        : [],
    };
  }));
}
