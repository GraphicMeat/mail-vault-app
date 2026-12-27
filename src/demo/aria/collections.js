import { examples } from './examples';

const unread = (row) => !row.flags.includes('\\Seen');
function matches(row, def, tags) {
  const text = [row.subject, row.text, row.from?.name, row.from?.address].join(' ').toLowerCase();
  return (
    (!def.accounts?.length || def.accounts.includes(row.accountId)) &&
    (!tags || !def.tags?.length || def.tags.every(id => tags.idsFor(row).includes(id))) &&
    (!def.starred || row.flags.includes('\\Flagged')) &&
    (!def.unread || unread(row)) &&
    text.includes((def.query || '').toLowerCase().trim())
  );
}
function membership(rows, picker) {
  const members = {};
  for (const row of rows) {
    const boxes = (members[row.accountId] ??= {});
    if (picker) (boxes[row.mailbox] ??= []).push(row.uid);
    else {
      const box = (boxes[row.mailbox] ??= { uids: [], unread: 0 });
      box.uids.push(row.uid);
      if (unread(row)) box.unread++;
    }
  }
  return members;
}

export function createReviewCollections(messages, saved = messages ? examples : [], tags) {
  const views = new Map(saved.map((view) => [view.id, view]));
  return (method, p = {}) => {
    if (tags && method.startsWith('tags.')) return tags.invoke(method, p);
    if (
      messages &&
      ['views.evaluate', 'views.hidden_members', 'views.picker_members', 'views.counts'].includes(
        method,
      )
    ) {
      const inbox = messages().filter(
        (row) => row.mailbox === 'INBOX' && (row.serverPresent || row.vaultPresent),
      );
      const select = (def) => inbox.filter((row) => matches(row, def, tags));
      if (method === 'views.evaluate') {
        const def = p.def || views.get(p.viewId)?.def;
        if (!def) return { available: false };
        const rows = select(def).filter((row) => !p.onlyUnread || unread(row)).sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
        return { available: true, rows: rows.slice(0, p.limit ?? rows.length), total: rows.length };
      }
      if (method === 'views.hidden_members') {
        const rows = inbox.filter((row) => {
          const ids = p.viewIdsByMailbox?.[row.accountId]?.[row.mailbox] ??
            p.viewIdsByAccount?.[row.accountId] ??
            p.viewIds ?? [...views.keys()];
          return ids.some((id) => views.has(id) && matches(row, views.get(id).def, tags));
        });
        return { available: true, members: membership(rows, false) };
      }
      const result = {};
      for (const [id, view] of views) {
        const rows = select(view.def);
        result[id] =
          method === 'views.picker_members'
            ? membership(rows, true)
            : p.unread
              ? { total: rows.length, unread: rows.filter(unread).length }
              : rows.length;
      }
      return method === 'views.counts' ? result : { available: true, members: result };
    }
    switch (method) {
      case 'fields.list':
      case 'tags.list':
      case 'scheduled.list':
      case 'people.review.list':
      case 'people.proposals':
      case 'people.journal':
        return [];
      case 'fields.values':
        return { values: p.items.map(() => ({})) };
      case 'tags.for_messages':
        return { tags: p.items.map(() => []) };
      case 'people.list':
        return { items: [], total: 0, indexReady: true };
      case 'people.owners':
      case 'people.stats':
      case 'views.counts':
        return {};
      case 'notes.list':
        return { cards: [] };
      case 'views.list':
        return Array.from(views.values());
      case 'views.save':
        views.set(p.view.id, p.view);
        return p.view;
      case 'views.delete':
        views.delete(p.id);
        return null;
      case 'views.reorder': {
        const sorted = p.ids.map((id) => views.get(id)).filter(Boolean);
        sorted.forEach((v, position) => {
          views.delete(v.id);
          views.set(v.id, { ...v, position });
        });
        return null;
      }
      case 'views.evaluate':
      case 'views.senders':
      case 'views.folders':
      case 'views.picker_members':
      case 'views.hidden_members':
      case 'views.keywords':
        return { available: false, reason: 'unavailable' };
    }
  };
}
