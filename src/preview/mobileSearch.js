import { dayStart, dayEnd } from '../utils/localDay';
import { senderMatches } from '../utils/queryGroups';
import { formatTag } from '../utils/searchTags';
import { parseSearchQuery } from '../utils/searchQuery';
import { viewDefFromRequest } from '../utils/viewDefFromSearch';
import { accountsInScope } from '../services/accountGroups';
import { _resolveMailboxPath, flattenMailboxes } from '../stores/slices/unifiedHelpers';
import { mailboxDescendants, SUBTREE_PREFIX } from '../services/workflows/mailboxTree';

// Both the index and the server take the words and filters. The server's rows
// are narrowed again here, and private tags and custom field values stay on
// the device.
function filtersFor(query, filters) {
  const { text, tags, fields, exclude, ...typed } = parseSearchQuery(query);
  const f = { ...filters };
  for (const [key, value] of Object.entries(typed)) if (value) f[key] = value;
  const criteria = {
    query: text,
    sender: f.sender || undefined,
    subject: f.subject || undefined,
    to: f.to || undefined,
    hasAttachments: !!f.hasAttachments,
    starred: !!f.starred,
    unread: !!f.unread,
    exclude,
  };
  if (f.dateFrom) criteria.dateFrom = Math.floor(dayStart(f.dateFrom).getTime() / 1000);
  if (f.dateTo) criteria.dateTo = Math.floor(dayEnd(f.dateTo).getTime() / 1000);
  return { criteria, tags, fields, folder: f.folder, location: f.location };
}

function mailboxes(mail, prefs, folder) {
  const scoped = mail.unifiedInbox
    ? accountsInScope(mail.accounts, { ...prefs, group: mail.unifiedGroup })
    : mail.accounts.filter((a) => a.id === mail.activeAccountId);
  return scoped.flatMap(({ id: accountId }) => {
    const boxes = flattenMailboxes(mail.accountMailboxes[accountId]);
    const current = !folder || folder === 'current' ? mail.activeMailbox : folder;
    const paths =
      current === 'all' && boxes.length
        ? boxes.filter((b) => !b.noselect && !b.noSelect).map((b) => b.path)
        : current?.startsWith(SUBTREE_PREFIX)
          ? mailboxDescendants(_resolveMailboxPath(boxes, current.slice(SUBTREE_PREFIX.length)), boxes)
          : // An account whose folders are not listed yet still has an inbox.
            [_resolveMailboxPath(boxes, !current || current === 'all' ? 'INBOX' : current)];
    return Array.from(new Set(paths.filter(Boolean)), (path) => ({ accountId, folder: path }));
  });
}

// The newest rows a search shows, as desktop's index (search_index DEFAULT_LIMIT).
export const SEARCH_LIMIT = 500;

const lower = (value) => String(value ?? '').toLocaleLowerCase();
function matches(row, f) {
  if ((f.hasAttachments && !row.hasAttachments) || (f.starred && !row.flagged) || (f.unread && row.seen))
    return false;
  const date = Math.floor(row.dateMs / 1000);
  if (date < f.dateFrom || date > f.dateTo) return false;
  const sender = lower([row.fromName, row.fromAddress].join(' '));
  if (
    !senderMatches(f.sender, sender) ||
    (f.subject && !lower(row.subject).includes(lower(f.subject)))
  )
    return false;
  const to = lower(row.to?.flatMap((a) => [a.name, a.address]).join(' '));
  if (f.to && !to.includes(lower(f.to))) return false;
  const text = lower([row.subject, row.snippet, sender, to].join(' '));
  return !f.exclude.some((word) => text.includes(lower(word)));
}

async function annotated(rpc, rows, ids, conditions) {
  if (!rows.length || (!ids.length && !conditions.length)) return rows;
  if (ids.some((id) => !id)) return [];
  const kept = [];
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const items = batch.map(({ accountId, folder, uid }) => ({ accountId, folder, uid }));
    const tagRows = ids.length ? (await rpc('mobile.tags.forMessages', { items })).tags : [];
    const fieldRows = conditions.length ? (await rpc('mobile.fields.values', { items })).values : [];
    batch.forEach((row, n) => {
      if (!ids.every((id) => tagRows[n]?.includes(id))) return;
      if (
        conditions.every(({ fieldId, value }) => {
          const current = fieldRows[n]?.[fieldId];
          return (
            fieldId &&
            current != null &&
            (value === null || [current].flat().some((v) => lower(v) === lower(value)))
          );
        })
      )
        kept.push(row);
    });
  }
  return kept;
}

// A bounded pool also stops issuing requests when the person dismisses or
// replaces the query. A failed mailbox must not discard the other results.
export async function searchPhone({ rpc, query, filters, mail, prefs, active, searchId, onRows }) {
  const plan = filtersFor(query, filters);
  const { criteria, location } = plan;
  const tasks = mailboxes(mail, prefs, plan.folder);
  // Keep the scope as it was executed, before the workers consume their queue.
  // Never infer it from hits, which omit accounts with no matches today.
  const paths = new Map();
  for (const { accountId, folder } of tasks) {
    if (!paths.has(accountId)) paths.set(accountId, []);
    paths.get(accountId).push(folder);
  }
  const targets = Array.from(paths, ([accountId, folders]) => ({
    accountId,
    localMailboxes: plan.folder === 'all' ? null : folders,
  }));
  const labels = plan.tags.length ? (await rpc('mobile.tags.list', {})).tags : [];
  const tagIds = plan.tags.map((name) => labels.find((t) => lower(t.name) === lower(name))?.id);
  const fieldSets = new Map();
  if (plan.fields.length) {
    for (const { accountId } of targets) {
      if (!active()) break;
      const { fields } = await rpc('mobile.fields.list', { accountId });
      fieldSets.set(
        accountId,
        plan.fields.map(({ name, value }) => ({
          fieldId: fields.find((f) => lower(f.name) === lower(name))?.id,
          value,
        })),
      );
    }
  }
  // A field with the same name can denote different IDs in different accounts.
  // A saved view can apply only one field condition to all its accounts.
  const fields = [...fieldSets.values()];
  const define = () => fields.some((set) => set.some((f, i) => f.fieldId !== fields[0][i].fieldId))
    ? { unsupported: ['fields'] }
    : viewDefFromRequest(
        {
          ...criteria,
          location,
          targets,
          unread: criteria.unread || null,
          starred: criteria.starred || null,
        },
        tagIds,
        fields[0] || [],
      );
  // No server has a key for attachments, tags or fields alone.
  const askable = ['query', 'sender', 'subject', 'to', 'starred', 'unread', 'dateFrom', 'dateTo'].some((key) => criteria[key])
    || criteria.exclude.length > 0;
  const premium = (await rpc('mobile.premium.status', {}).catch(() => null))?.premium === true;
  const count = premium ? Math.min(5, Math.max(1, Math.floor(prefs.searchMailboxConcurrency || 3))) : 1;
  const rows = new Map();
  const failed = new Map();
  let sources = 0;
  const newest = () => [...rows.values()].sort((a, b) => b.dateMs - a.dateMs);
  async function collect(target, server) {
    let found = [];
    if (server) {
      if (!askable) return;
      const response = await rpc('mobile.search.server', { ...target, ...criteria, searchId });
      // Graph has no key for some filters, and no server for attachments.
      found = response.rows.filter((row) => matches(row, criteria));
    } else {
      const query = [criteria.query, ...plan.tags.map((name) => formatTag('tag', name))].join(' ').trim();
      let cursor;
      do {
        const response = await rpc('mobile.search.local', {
          ...target,
          ...criteria,
          query,
          cursor,
          fieldFilter: plan.fields.length > 0,
        });
        found.push(...response.rows);
        if (!response.cursor || response.cursor === cursor) break;
        cursor = response.cursor;
        // Past the limit is enough to know the list is cut; never read the whole index.
      } while (active() && found.length <= SEARCH_LIMIT);
    }
    const kept = await annotated(rpc, found, server ? tagIds : [], fieldSets.get(target.accountId) || []);
    for (const row of kept) rows.set(JSON.stringify([row.accountId, row.folder, row.uid]), row);
    if (kept.length && active()) onRows?.(newest());
    sources++;
  }
  async function worker(queue, server) {
    if (server ? location === 'local' : location === 'server') return;
    while (active() && queue.length) {
      const target = queue.shift();
      try {
        await collect(target, server);
      } catch {
        failed.set(`${target.accountId}|${target.folder}`, target);
      }
    }
  }
  // The phone's own index first, every folder of it: it answers at once, a server takes its time.
  const readAll = async () => {
    for (const server of [false, true]) {
      const queue = [...tasks];
      await Promise.all(Array.from({ length: Math.min(count, queue.length) }, () => worker(queue, server)));
    }
  };
  await readAll();
  // Nothing as typed: the closest words the index holds, as desktop's daemon does.
  let closeMatch = null;
  if (!rows.size && active() && location !== 'server' && (criteria.query || criteria.sender)) {
    const near = (
      await rpc('mobile.search.close', {
        targets: targets.map((t) => ({ accountId: t.accountId, folders: t.localMailboxes })),
        query: criteria.query,
        sender: criteria.sender,
      }).catch(() => null)
    )?.closeMatch;
    if (near) {
      const typed = { query: criteria.query, sender: criteria.sender };
      Object.assign(criteria, { query: near.query, sender: near.sender || undefined });
      // The phone holds only recent mail: the server is asked for them too.
      await readAll();
      if (rows.size) closeMatch = near;
      else Object.assign(criteria, typed);
    }
  }
  const error =
    location === 'server' && !askable
      ? 'mobile.search.serverWords'
      : failed.size
        ? sources
          ? 'mobile.search.partial'
          : 'search.allSourcesFailed'
        : null;
  const sorted = newest();
  // `matched` is what was read, a floor once a folder was cut at the limit.
  const coverage = sorted.length > SEARCH_LIMIT ? { matched: sorted.length, shown: SEARCH_LIMIT } : null;
  return { rows: sorted.slice(0, SEARCH_LIMIT), error, failed: [...failed.values()], definition: define(), coverage, closeMatch };
}
