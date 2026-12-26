// Search and saved views share the same assignments in the fictional mailbox.
const fixtures = [
  ['Finance', '#62d8ae', /invoice|receipt|payment|statement|billing/i],
  ['Clients', '#83baff', /client|rackandrind|skewer|tenderloin|sizzlemedia/i],
  ['Design', '#c19bff', /design|proofs?|artwork|brand|typeface|licence/i],
  ['Travel', '#ffbc77', /train|ticket|copenhagen|hotel|check-in|luggage/i],
  ['Follow up', '#ff91a9', /please|confirm|question|approve|renew|follow up/i],
];

const key = ({ accountId, mailbox, uid }) => JSON.stringify([accountId, mailbox, uid]);

export function createSearchTags(messages, saved) {
  const tags = saved?.tags ?? fixtures.map(([name, color]) => ({ id: 'demo-' + name, name, color }));
  const byMessage = new Map(saved?.assignments);
  if (!saved) {
    for (const row of messages) {
      const text = [row.from?.address, row.subject, row.text].join(' ');
      byMessage.set(key(row), tags.filter((_, i) => fixtures[i][2].test(text)).map(tag => tag.id));
    }
  }
  const idsFor = item => byMessage.get(key(item)) ?? [];
  return {
    snapshot: () => structuredClone({ tags, assignments: [...byMessage] }),
    idsFor,
    invoke(method, params = {}) {
      switch (method) {
        case 'tags.list':
          return tags.map(tag => ({ ...tag }));
        case 'tags.for_messages':
          return { tags: params.items.map(item => [...idsFor(item)]) };
        case 'tags.ensure': {
          const name = params.name.trim();
          const existing = tags.find(tag => tag.name.toLowerCase() === name.toLowerCase());
          if (existing) return { ...existing };
          const tag = { id: 'demo-' + name, name, color: params.color || '#83baff' };
          tags.push(tag);
          return { ...tag };
        }
        case 'tags.assign':
        case 'tags.unassign':
          for (const item of params.items) {
            const ids = new Set(idsFor(item));
            if (method === 'tags.assign') ids.add(params.tagId);
            else ids.delete(params.tagId);
            byMessage.set(key(item), [...ids]);
          }
          return null;
      }
    },
  };
}
