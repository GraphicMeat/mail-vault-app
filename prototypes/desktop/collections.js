import { scheduled } from './scheduled.js';

// The desktop demo has no native contacts or search index. Derive these views
// from the same five simulated accounts as the inbox, including changes to mail.
const lower = (text) => (text ?? '').trim().toLowerCase();
const addressOf = (item) => lower(typeof item === 'string' ? item : item?.address);
const unique = (values) => [...new Set(values.filter(Boolean))];
const clone = (value) => JSON.parse(JSON.stringify(value));
const messageKey = (m) => m.accountId + '|' + (m.messageId || m.mailbox + '|' + m.uid);
const owners = (people) =>
  new Map(people.flatMap((p) => p.emails.map((email) => [email, { personId: p.id, favorite: p.vip }])));

function person(id, { displayName, emails = [], phones = [], org = '', notes = '', vip = false }) {
  return {
    id,
    displayName,
    emails: unique(emails.map(lower)),
    phones: unique(phones),
    org,
    notes,
    vip,
    pinned: false,
    blocked: false,
  };
}

function card(p) {
  if (!p) throw new Error('E_NOT_FOUND: person');
  const recordId = p.id;
  return {
    ...p,
    emails: p.emails.map((address) => ({ address, recordId, label: '' })),
    phones: p.phones.map((number) => ({ number, recordId, label: '' })),
    recordIds: [recordId],
    sourceKinds: ['local'],
  };
}

function initialData(messages) {
  const people = [];
  for (const [displayName, org, vip] of [
    ['Ana Brandt', 'Sizzle Media', true],
    ['Nell Okafor', 'Smokehouse Design', true],
    ['Mara Cole', 'Northstar'],
    ['Dario Vella', 'Rack & Rind'],
    ['Ivo Chen', 'Skewer Press'],
    ['Lena Ortiz', 'Tenderloin Type'],
    ['Ida Marsh', '', true],
    ['Alex Marsh', ''],
    ['Nadia Wells', 'Book Club'],
    ['Iris Marsh', ''],
  ]) {
    const emails = messages.filter((m) => m.from.name === displayName).map((m) => m.from.address);
    if (emails.length) people.push(person('contact-' + people.length, { displayName, emails, org, vip }));
  }
  const tags = [
    { id: 'proofs', name: 'Proofs', color: '#3182ce' },
    { id: 'travel', name: 'Travel', color: '#168574' },
    { id: 'receipts', name: 'Receipts', color: '#b67614' },
  ];
  const byMessage = {};
  for (const m of messages) {
    if (m.mailbox !== 'INBOX') continue;
    if (m.threadId === 'launch') byMessage[messageKey(m)] = ['proofs'];
    if (m.subject.includes('Copenhagen')) byMessage[messageKey(m)] = ['travel'];
    if (/invoice/i.test(m.subject)) byMessage[messageKey(m)] = ['receipts'];
  }
  return { people, tags, byMessage, dismissed: [], journal: [], next: 100 };
}

function page(rows, { query, sort = 'name', offset = 0, limit = 50, vipOnly }) {
  const name = (p) => p.displayName || p.name || p.address || p.primaryEmail || '';
  const hits = rows.filter(
    (p) =>
      (!vipOnly || p.vip) &&
      lower([name(p), p.address, p.org, ...(p.emails || [])].join(' ')).includes(lower(query)),
  );
  hits.sort(
    (a, b) =>
      Number(!!b.pinned) - Number(!!a.pinned) ||
      (sort === 'total' ? b.total - a.total : sort === 'last' ? b.lastMs - a.lastMs : 0) ||
      name(a).localeCompare(name(b)),
  );
  return { items: hits.slice(offset, offset + limit), total: hits.length, indexReady: true };
}

// The backend can retain a local copy after moving a message. Count it once.
function correspondence(messages, own, addresses) {
  const hits = new Map();
  for (const m of messages) {
    if ((!m.serverPresent && !m.vaultPresent) || ['Drafts', 'Trash', 'Junk'].includes(m.mailbox)) continue;
    const from = addressOf(m.from);
    const to = [...m.to, ...m.bcc].some((r) => addresses.includes(addressOf(r)));
    const direction = addresses.includes(from)
      ? 'received'
      : own.has(from) && to
        ? 'sent'
        : m.cc.some((r) => addresses.includes(addressOf(r)))
          ? 'cc'
          : to
            ? 'other'
            : null;
    if (!direction) continue;
    const key = messageKey(m);
    if (!hits.has(key) || m.serverPresent) {
      hits.set(key, {
        accountId: m.accountId,
        mailboxPath: m.mailbox,
        uid: m.uid,
        sortMs: Date.parse(m.date),
        subject: m.subject,
        direction,
      });
    }
  }
  return [...hits.values()].sort((a, b) => b.sortMs - a.sortMs);
}

function stats(rows) {
  const count = (key) => rows.filter((r) => r.direction === key).length;
  return {
    received: count('received'),
    sentTo: count('sent'),
    cc: count('cc'),
    total: rows.length,
    firstMs: rows.at(-1)?.sortMs ?? null,
    lastMs: rows[0]?.sortMs ?? null,
  };
}

function noteCards(messages, { accounts, includeDone }, data) {
  const ids = new Set(accounts.map((a) => a.accountId));
  const own = new Set(
    accounts
      .flatMap((a) => [a.address, ...(a.aliases || [])])
      .filter(Boolean)
      .map(lower),
  );
  const doneTag = data.tags.find((t) => lower(t.name) === 'done');
  const cards = new Map();
  for (const m of messages) {
    if (
      !ids.has(m.accountId) ||
      !m.vaultPresent ||
      !m.serverPresent ||
      ['Drafts', 'Trash', 'Junk'].includes(m.mailbox)
    )
      continue;
    const recipients = [...m.to, ...m.cc, ...m.bcc];
    if (!own.has(addressOf(m.from)) || !recipients.length || recipients.some((r) => !own.has(addressOf(r))))
      continue;
    const key = m.messageId || messageKey(m);
    if (!cards.has(key)) {
      const match = m.subject.match(/(?:^|\s)#([\p{L}\d_]+)/u);
      const subject = match ? m.subject.replace(match[0], '').trim() : m.subject;
      const snippet = m.snippet || m.text || '';
      const links = unique((subject + ' ' + snippet).match(/https?:\/\/[^\s<>]+/g) || []);
      const attachments = m.attachments.map((file, partIndex) => ({
        name: file.filename,
        mime: file.contentType,
        partIndex,
      }));
      const column = match
        ? match[1]
        : attachments.some((a) => a.mime?.startsWith('image/'))
          ? 'Photos'
          : attachments.length
            ? 'Files'
            : links.length
              ? 'Links'
              : 'Notes';
      cards.set(key, {
        key,
        subject,
        snippet,
        links,
        attachments,
        column,
        accountId: m.accountId,
        date: Math.floor(Date.parse(m.date) / 1000),
        copies: [],
        starred: false,
        done: false,
      });
    }
    const note = cards.get(key);
    note.copies.push({
      accountId: m.accountId,
      mailbox: m.mailbox,
      uid: m.uid,
      flags: m.flags,
      messageId: m.messageId,
    });
    if (m.flags.includes('\\Flagged')) note.starred = true;
    if (doneTag && data.byMessage[messageKey(m)]?.includes(doneTag.id)) note.done = true;
  }
  return { cards: [...cards.values()].filter((c) => !c.done || includeDone) };
}

export function enhanceCollections(backend) {
  let data = initialData(backend.snapshot().messages);
  const saved = (value) => {
    backend.invoke('demo_emit_event', { event: 'demo:state', payload: { type: 'collections' } });
    return value;
  };

  function contactChange(op, next) {
    data.journal.unshift({ op, id: data.next++, tsMs: Date.now(), undone: false, before: data.people });
    data.journal.length = Math.min(30, data.journal.length);
    data.people = next;
  }

  function tagFor(name, color = '') {
    let tag = data.tags.find((t) => lower(t.name) === lower(name));
    if (!tag) {
      tag = { id: 'tag-' + data.next++, name: name.trim(), color };
      data.tags.push(tag);
    }
    return tag;
  }

  function handle(method, p) {
    // Defer cloning the snapshot until a query actually needs mail.
    let rows;
    const mail = () => (rows ??= backend.snapshot().messages);
    const own = new Set([...backend.accounts.map((a) => a.email), ...(p.ownAddresses || [])].map(lower));
    const find = (id) => data.people.find((person) => person.id === id);
    const related = (addresses) => correspondence(mail(), own, addresses);
    const keyFor = (item) =>
      messageKey(
        item.messageId
          ? item
          : mail().find(
              (m) => m.accountId === item.accountId && m.mailbox === item.mailbox && m.uid === item.uid,
            ) || item,
      );
    switch (method) {
      case 'people.list':
        return page(
          data.people.map((person) => ({
            ...person,
            primaryEmail: person.emails[0],
            ...stats(related(person.emails)),
          })),
          p,
        );
      case 'people.get':
        return card(find(p.id));
      case 'people.owners': {
        const lookup = owners(data.people);
        return Object.fromEntries(
          p.addresses
            .map(lower)
            .filter((a) => lookup.has(a))
            .map((a) => [a, lookup.get(a)]),
        );
      }
      case 'people.stats':
        return Object.fromEntries([
          ...(p.ids || []).map((id) => [id, stats(related(find(id)?.emails || []))]),
          ...(p.addresses || []).map(lower).map((a) => [a, stats(related([a]))]),
        ]);
      case 'people.messages': {
        const hits = related(p.id ? find(p.id)?.emails || [] : [lower(p.address)]).filter(
          (row) =>
            (!p.direction || row.direction === p.direction) &&
            (!p.accountId || row.accountId === p.accountId) &&
            lower(row.subject).includes(lower(p.text)),
        );
        const offset = p.after?.offset || 0;
        const items = hits.slice(offset, offset + (p.limit || 50));
        const end = offset + items.length;
        return { items, next: end < hits.length ? { offset: end } : null };
      }
      case 'people.senders':
      case 'people.review.list': {
        const lookup = owners(data.people);
        const names = new Map(mail().map((m) => [addressOf(m.from), m.from.name]));
        const senders = [...names]
          .filter(([a]) => !own.has(a))
          .map(([address, name]) => ({ address, name, ...lookup.get(address), ...stats(related([address])) }))
          .filter((s) => s.received);
        if (method === 'people.senders') return page(senders, p);
        return senders
          .filter(
            (s) =>
              !s.personId &&
              !data.dismissed.includes(s.address) &&
              !/newsletter|noreply|\.invalid$/i.test(s.address),
          )
          .sort((a, b) => b.sentTo - a.sentTo || b.received - a.received || b.lastMs - a.lastMs)
          .slice(0, p.limit || 100);
      }
      case 'people.review.dismiss':
        data.dismissed = unique([...data.dismissed, ...p.addresses.map(lower)]);
        return saved({ ok: true });
      case 'people.review.accept': {
        const next = [...data.people];
        const ids = p.items.map(({ address, name }) => {
          const email = lower(address);
          const found = next.find((p) => p.emails.includes(email));
          if (found) return found.id;
          const added = person('contact-' + data.next++, { displayName: name || email, emails: [email] });
          next.push(added);
          return added.id;
        });
        if (next.length !== data.people.length) contactChange('create', next);
        return saved({ ids });
      }
      case 'people.create': {
        const added = person('contact-' + data.next++, p);
        contactChange('create', [...data.people, added]);
        return saved(card(added));
      }
      case 'people.update': {
        const edited = { ...find(p.id), ...p.patch };
        if (p.patch.emails) edited.emails = unique(p.patch.emails.map(lower));
        contactChange(
          'edit',
          data.people.map((person) => (person.id === p.id ? edited : person)),
        );
        return saved(card(edited));
      }
      case 'people.delete':
        contactChange(
          'delete',
          data.people.filter((person) => person.id !== p.id),
        );
        return saved({ ok: true });
      case 'people.merge_preview':
      case 'people.merge': {
        const people = p.ids.map(find);
        const merged = {
          ...find(p.keepId),
          emails: unique(people.flatMap((c) => c.emails)),
          phones: unique(people.flatMap((c) => c.phones)),
          notes: unique(people.map((c) => c.notes)).join('\n'),
          vip: people.some((c) => c.vip),
        };
        if (method === 'people.merge_preview') return card(merged);
        contactChange('merge', [...data.people.filter((c) => !p.ids.includes(c.id)), merged]);
        return saved(card(merged));
      }
      case 'people.journal':
        return data.journal
          .slice(0, p.limit || 30)
          .map(({ id, tsMs, op, undone }) => ({ id, tsMs, op, undone }));
      case 'people.undo': {
        const last = data.journal.find((entry) => !entry.undone);
        if (!last) return { ok: false };
        data.people = last.before;
        last.undone = true;
        return saved({ ok: true });
      }
      case 'tags.list':
        return data.tags.map((t, position) => ({
          ...t,
          position,
          count: Object.values(data.byMessage).filter((ids) => ids.includes(t.id)).length,
        }));
      case 'tags.ensure':
        return saved(tagFor(p.name, p.color));
      case 'tags.rename':
      case 'tags.set_color': {
        const tag = data.tags.find((t) => t.id === p.id);
        if (method === 'tags.rename') tag.name = p.name;
        else tag.color = p.color;
        return saved(null);
      }
      case 'tags.delete':
        data.tags = data.tags.filter((t) => t.id !== p.id);
        for (const key of Object.keys(data.byMessage))
          data.byMessage[key] = data.byMessage[key].filter((id) => id !== p.id);
        return saved(null);
      case 'tags.for_messages':
        return { tags: p.items.map((item) => data.byMessage[keyFor(item)] || []) };
      case 'notes.list':
        return noteCards(mail(), p, data);
      case 'notes.set_done':
      case 'tags.assign':
      case 'tags.unassign': {
        const tagId = method === 'notes.set_done' ? tagFor('Done').id : p.tagId;
        const add = method === 'notes.set_done' ? p.done : method === 'tags.assign';
        let count = 0;
        for (const item of p.copies || p.items) {
          const key = keyFor(item);
          const existing = data.byMessage[key] || [];
          if (existing.includes(tagId) === add) continue;
          data.byMessage[key] = add ? [...existing, tagId] : existing.filter((id) => id !== tagId);
          count++;
        }
        return saved({ count });
      }
    }
  }

  return {
    ...backend,
    async invoke(command, args = {}) {
      const method = command === 'daemon_rpc' ? args.method : command;
      const params = command === 'daemon_rpc' ? args.params || {} : args;
      if (
        (method === 'maildir_read' && params.mailbox === 'Scheduled') ||
        /^scheduled\.(list|create|update|cancel|send_now|demo_tick)$/.test(method)
      )
        return clone(await scheduled(backend, data, saved, method, params));
      if (command === 'daemon_rpc' && args.method === 'compose.send' && args.params?.cancelScheduledId) {
        const result = await backend.invoke(command, args);
        if (result?.success)
          await scheduled(backend, data, saved, 'scheduled.cancel', { id: args.params.cancelScheduledId });
        return result;
      }
      if (command === 'daemon_rpc' && /^(people|notes|tags)\./.test(args.method)) {
        const result = handle(args.method, args.params || {});
        if (result !== undefined) return clone(result);
      }
      return backend.invoke(command, args);
    },
    exportState: () => ({ ...backend.exportState(), desktopCollections: clone(data) }),
    restoreState(state) {
      backend.restoreState(state);
      data = state.desktopCollections ? clone(state.desktopCollections) : initialData(state.messages);
    },
    reset() {
      backend.reset();
      data = initialData(backend.snapshot().messages);
    },
  };
}
