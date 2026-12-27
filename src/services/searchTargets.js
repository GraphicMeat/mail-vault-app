import { hasValidCredentials } from './authUtils.js';
import { accountsInScope } from './accountGroups.js';
import { getAccountCacheMailboxes } from './cacheManager.js';
import { mailboxDescendants, SUBTREE_PREFIX, isLocalMailbox } from './workflows/mailboxTree.js';
import { _resolveMailboxPath, flattenMailboxes } from '../stores/slices/unifiedHelpers.js';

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

// The folders a search's typeahead reads senders from: the ones the search
// itself reads on the open account (none is every folder).
export function suggestionMailboxes(mail, folder) {
  return resolveLocalScope(mail?.mailboxes ?? [], mail, folder) ?? [];
}

export async function mailboxTreeFor(accountId, mail) {
  if (accountId === mail?.activeAccountId) return mail.mailboxes ?? [];
  return getAccountCacheMailboxes(accountId) ?? [];
}

export async function buildSearchTargets(mail, settings, searchFilters) {
  const folder = searchFilters?.folder || 'current';
  const crossAccountUnifiedScope = mail.unifiedInbox
    && (folder === 'current' || folder === 'all' || !!searchFilters?.everyAccount);
  const visibleAccounts = accountsInScope(mail.accounts, { ...settings, group: crossAccountUnifiedScope ? mail.unifiedGroup : null });
  const accounts = visibleAccounts.filter(account =>
    crossAccountUnifiedScope || account.id === mail.activeAccountId);

  return Promise.all(accounts.map(async account => {
    const tree = await mailboxTreeFor(account.id, mail);
    const serverMailboxes = resolveServerScope(account, tree, mail, folder);
    const canSearchServer = searchFilters?.location !== 'local'
      && account.oauth2Transport !== 'graph'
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
