// A saved view's definition from a search, for both apps (desktop's viewStore `defFromSearch`, the
// phone's search screen): pure, no store. Typed operators win, as they do for the search itself.
// A view has no home for `to:`, `subject:`, `in:` or `-word`; they are left out rather than
// searched for as text. `tags` are the app's tags (`{id, name}`); `filters` desktop's search
// filters (the phone has none).
import { parseSearchQuery } from './searchQuery.js';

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
