// A saved view's definition from a search, for both apps (desktop's viewStore `defFromSearch`, the
// phone's search screen): pure, no store. Typed operators win, as they do for the search itself.
// `tags` are the app's tags (`{id, name}`); `filters` are the filter panel's selections.
import { parseSearchQuery } from './searchQuery.js';

function operators({ to, subject, exclude }) {
  return {
    ...(to?.trim() && { to: to.trim() }),
    ...(subject?.trim() && { subject: subject.trim() }),
    ...(exclude?.length && { excludeTerms: exclude }),
  };
}

// Views run against the index, where a server/vault source choice is unavailable.
// Mailbox paths apply to every named account. Taking their union would include
// mail the search never matched, including in "select all" actions on the view.
// Never persist a target itself: it can contain the account's credentials.
export function viewDefFromRequest(request, tagIds, fieldConditions) {
  const { query, sender, dateFrom, dateTo, hasAttachments, unread, starred, targets, location } = request;
  const unsupported = [];
  if (location && location !== 'all') unsupported.push(location);
  if (!targets.length || targets.some(target => !target.accountId)) unsupported.push('accounts');
  if (fieldConditions.some(field => !field.fieldId)) unsupported.push('fields');
  if (tagIds.some(id => !id || id.startsWith('\u0000'))) unsupported.push('tags');
  const scopes = targets.map(({ localMailboxes }) => localMailboxes === null
    ? null : [...new Set(localMailboxes || [])].sort());
  if (scopes.some(scope => scope?.length === 0 || JSON.stringify(scope) !== JSON.stringify(scopes[0]))) {
    unsupported.push('folder');
  }
  if (unsupported.length) return { unsupported };
  return {
    query, sender, dateFrom, dateTo, hasAttachments, unread, starred,
    ...operators(request),
    tags: tagIds,
    fields: fieldConditions.map(({ fieldId, value }) => ({
      fieldId, op: value === null ? 'isSet' : 'is', value,
    })),
    accounts: targets.map(({ accountId }) => accountId),
    mailboxes: scopes[0] || [],
  };
}

export function viewDefFromSearch(query, tags = [], filters = null) {
  const parsed = parseSearchQuery(query || '');
  const named = parsed.tags.map((name) => tags
    .find((tag) => tag.name?.toLocaleLowerCase() === name.toLocaleLowerCase())?.id)
    .filter(Boolean);
  const dateFrom = parsed.dateFrom || filters?.dateFrom;
  const dateTo = parsed.dateTo || filters?.dateTo;
  return {
    query: parsed.text,
    tags: named,
    ...operators({ to: parsed.to || filters?.to, subject: parsed.subject || filters?.subject, exclude: parsed.exclude }),
    ...(parsed.folder && parsed.folder !== 'all' && { mailboxes: [parsed.folder] }),
    sender: parsed.sender || filters?.sender || null,
    hasAttachments: parsed.hasAttachments || !!filters?.hasAttachments,
    ...(parsed.unread ? { unread: true } : {}),
    ...(parsed.starred || filters?.starred ? { starred: true } : {}),
    dateFrom: dateFrom ? Math.floor(new Date(dateFrom).getTime() / 1000) : null,
    // The search's end day is inclusive (`toEpochSeconds`), so the view keeps that whole day too,
    // not just its first second.
    dateTo: dateTo ? Math.floor(new Date(dateTo).getTime() / 1000) + 86_399 : null,
  };
}
