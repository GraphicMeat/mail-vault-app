import { parseGroups, parseSenders } from '../../src/utils/queryGroups.js';
import { recipientChoices, senderState } from '../../src/utils/senderRules.js';
import { cancelPhoneSearch, phoneIndex, phoneSearch } from './mobileIndex.js';

// Keep the resolved, non-secret scope of a search. The normal view builder
// intentionally drops several operators. A saved demo search must reopen with
// the same messages, even after changing folders or signing into another inbox.
export function searchDefinition(request, tags, fieldConditions) {
  const {
    targets,
    query,
    location,
    sender,
    to,
    subject,
    exclude,
    dateFrom,
    dateTo,
    hasAttachments,
    unread,
    starred,
  } = request;
  return {
    query,
    sender,
    dateFrom,
    dateTo,
    hasAttachments,
    unread,
    starred,
    tags,
    fields: fieldConditions.map(({ fieldId, value }) => ({
      fieldId,
      op: value === null ? 'isSet' : 'is',
      value,
    })),
    accounts: targets.map((t) => t.accountId),
    mailboxes: [...new Set(targets.flatMap((t) => t.localMailboxes || []))],
    search: {
      location,
      to,
      subject,
      exclude,
      query,
      folders: Object.fromEntries(targets.map((t) => [t.accountId, t.localMailboxes])),
    },
  };
}

const lower = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();
const unread = (m) => !m.flags.includes('\\Seen');
const terms = (text) => lower(text).match(/[\p{L}\d][\p{L}\d_-]{2,}/gu) || [];
const address = (a) => [a?.name, a?.address].join(' ');
const body = (m) => lower([address(m.from), m.to.map(address).join(' '), m.subject, m.text].join(' '));
const optional = (list, item) => !list?.length || list.includes(item);
const sameFlag = (expected, actual) => expected == null || expected === actual;
const roleOrder = ['inbox', 'sent', 'drafts', 'archive', 'junk', 'trash'];

function dates(def) {
  const now = new Date();
  const year = now.getFullYear(),
    month = now.getMonth();
  const boundary = (y, m) => new Date(y, m, 1).getTime() / 1000;
  switch (def.range) {
    case 'thisMonth':
      return [boundary(year, month), boundary(year, month + 1) - 1];
    case 'lastMonth':
      return [boundary(year, month - 1), boundary(year, month) - 1];
    case 'thisYear':
      return [boundary(year, 0), boundary(year + 1, 0) - 1];
    case 'lastYear':
      return [boundary(year - 1, 0), boundary(year, 0) - 1];
  }
  if (def.withinDays > 0) return [now.getTime() / 1000 - 86400 * def.withinDays, Infinity];
  // The view editor emits UTC midnight for a selected end day. Search
  // already supplies the last second of that day.
  const end = def.dateTo ?? Infinity;
  return [def.dateFrom ?? -Infinity, end % 86400 === 0 ? end + 86399 : end];
}

function fieldMatches(fields, { fieldId, op, value }) {
  const held = fields?.[fieldId];
  if (op === 'isEmpty') return held == null;
  if (held == null) return false;
  if (op === 'isSet') return true;
  if (op === 'before') return held < value;
  if (op === 'after') return held > value;
  const matches = [held].flat().some((item) => lower(item) === lower(value));
  return op === 'isNot' ? !matches : op === 'is' && matches;
}

function predicate(def, accounts, folder, tags, fields, phone) {
  const [start, end] = dates(def);
  const search = def.search;
  const query = search?.query === def.query ? [[lower(def.query)]] : parseGroups(lower(def.query));
  const senders = parseSenders(lower(def.sender));
  const includes = (text, groups) => groups.some((group) => group.every((word) => text.includes(word)));
  // A change in the editor replaces the original search's folder scope.
  const paths = [
    ...new Set(
      Object.values(search?.folders || {})
        .flat()
        .filter(Boolean),
    ),
  ];
  const keepScope =
    paths.length === def.mailboxes?.length && paths.every((path) => def.mailboxes.includes(path));

  return (m, i) => {
    const { accountId: id, mailbox, flags } = m;
    const account = accounts.get(id);
    if (
      !account ||
      !optional(def.accounts, id) ||
      !optional(def.mailboxes, mailbox) ||
      (folder && folder[id] !== mailbox) ||
      def.mailboxesExcluded?.includes(mailbox) ||
      def.excludeSpecial?.some((role) => (account.specialUse?.[role] ?? role.slice(1)) === mailbox)
    )
      return false;
    if (
      (keepScope && !optional(search?.folders?.[id], mailbox)) ||
      (search?.location === 'server' && !m.serverPresent) ||
      (search?.location === 'local' && !(phone ? phone.has(m) : m.vaultPresent))
    )
      return false;
    if (
      !sameFlag(def.unread, unread(m)) ||
      !sameFlag(def.starred, flags.includes('\\Flagged')) ||
      !sameFlag(def.answered, flags.includes('\\Answered')) ||
      (def.hasAttachments && !m.hasAttachments)
    )
      return false;
    const time = Math.floor(Date.parse(m.date) / 1000);
    if (time < start || time > end) return false;
    if (
      def.tags?.some((tag) => !tags[i]?.includes(tag)) ||
      def.fields?.some((rule) => !fieldMatches(fields[i], rule))
    )
      return false;
    const from = lower(m.from?.address);
    if (def.notFromMe && account.own.has(from)) return false;
    if (def.toMe && !account.own.has(from) && !recipientChoices(m).some((a) => account.own.has(a)))
      return false;
    if (def.excludeRecipients?.length && recipientChoices(m).some((a) => def.excludeRecipients.includes(a)))
      return false;
    if (
      def.excludeMessages?.includes(
        m.messageId?.replace(/^[<>\s]+|[<>\s]+$/g, '') || 'u:' + m.vaultDir + ':' + m.uid,
      )
    )
      return false;
    if (['blocked', 'outside'].includes(senderState(def, from)) || !includes(lower(address(m.from)), senders))
      return false;
    // Saved searches carry the app's operators at the top level (viewDefFromSearch).
    const to = search?.to ?? def.to;
    const subject = search?.subject ?? def.subject;
    const exclude = search?.exclude ?? def.excludeTerms;
    if (to && !lower(m.to.map(address).join(' ')).includes(lower(to))) return false;
    if (subject && !lower(m.subject).includes(lower(subject))) return false;
    const matches = (row) => {
      const text = body(row);
      return includes(text, query) && !exclude?.some((word) => text.includes(lower(word)));
    };
    if (!phone || !search) return matches(m);
    return (
      (search.location !== 'server' && phone.has(m) && matches(phone.get(m))) ||
      (search.location !== 'local' && m.serverPresent && matches(m))
    );
  };
}

function byCount(items) {
  return [...items.values()].sort((a, b) => b.count - a.count);
}

function sendersOf(rows, accounts) {
  const senders = new Map();
  for (const m of rows) {
    const email = lower(m.from?.address);
    if (!email) continue;
    if (!senders.has(email))
      senders.set(email, {
        address: email,
        name: m.from.name,
        count: 0,
        own: accounts.get(m.accountId)?.own.has(email),
      });
    senders.get(email).count++;
  }
  return byCount(senders);
}

function suggestions(rows, accounts, { prefix, mailboxes, limit = 10, offset = 0 }, method) {
  const needle = lower(prefix).replace(/^from:/, '');
  if (!needle && method === 'search.suggest') return [];
  const scope = rows.filter((m) => optional(mailboxes, m.mailbox));
  const senders = sendersOf(scope, accounts).filter((s) => lower(address(s)).includes(needle));
  if (method === 'views.suggest_senders') return senders.slice(0, limit);
  const counts = new Map();
  for (const m of scope) {
    for (const term of new Set(
      terms(
        [
          m.subject,
          ...(m.attachments || []).map((file) => file.filename),
          (method === 'search.suggest' && m.text) || '',
        ].join(' '),
      ),
    )) {
      if (!term.startsWith(needle)) continue;
      if (!counts.has(term)) counts.set(term, { kind: 'term', term, count: 0 });
      counts.get(term).count++;
    }
  }
  if (method === 'views.suggest_terms') return byCount(counts).slice(offset, offset + limit);
  return [...senders.map((sender) => ({ kind: 'sender', ...sender })), ...byCount(counts)].slice(0, limit);
}

function keywords(rows, p) {
  const m = rows.find(
    (row) => row.accountId === p.accountId && row.mailbox === p.mailbox && row.uid === p.uid,
  );
  if (!m) return { available: false, keywords: [] };
  const found = new Map();
  const add = (text, source) => {
    for (const term of terms(text)) {
      if (/^(the|this|and|from|with|for|that|was|are|has|you|your|our|can|will|have)$/.test(term)) continue;
      if (!found.has(term))
        found.set(term, {
          term,
          source,
          kind: /\d/.test(term) ? 'identifier' : 'word',
          tf: 0,
          df: rows.filter((row) => body(row).includes(term)).length,
        });
      found.get(term).tf++;
    }
  };
  add(m.subject + ' ' + m.text, 'body');
  if (p.withAttachments) for (const file of m.attachments || []) add(file.filename, 'attachment');
  return {
    available: true,
    keywords: [...found.values()].sort((a, b) => b.tf / (1 + b.df) - a.tf / (1 + a.df)).slice(0, 24),
  };
}

function keywordDetail(rows, accounts, term) {
  const hits = rows.filter((m) => body(m).includes(lower(term)));
  const subjects = new Map();
  for (const row of hits) {
    const subject = row.subject.replace(/^(?:(?:re|fwd?):\s*)+/i, '');
    const key = lower(subject);
    if (!subjects.has(key))
      subjects.set(key, { subject, sender: row.from.name || row.from.address, count: 0 });
    subjects.get(key).count++;
  }
  return {
    available: true,
    total: hits.length,
    senders: sendersOf(hits, accounts).slice(0, 10),
    subjects: byCount(subjects).slice(0, 10),
  };
}

function foldersOf(rows, accounts) {
  const groups = new Map();
  for (const { accountId, mailbox, flags } of rows) {
    const special = Object.entries(accounts.get(accountId).specialUse || {}).find(
      ([, box]) => box === mailbox,
    )?.[0];
    const role = lower(special?.slice(1) ?? mailbox);
    const key = roleOrder.includes(role) ? role : 'box:' + mailbox;
    if (!groups.has(key))
      groups.set(key, {
        key,
        role: key === role ? role : undefined,
        name: mailbox,
        targets: {},
        count: 0,
        unread: 0,
      });
    const group = groups.get(key);
    group.targets[accountId] = mailbox;
    group.count++;
    if (unread({ flags })) group.unread++;
  }
  const rank = ({ role }) => (role ? roleOrder.indexOf(role) : roleOrder.length);
  return { available: true, folders: [...groups.values()].sort((a, b) => rank(a) - rank(b)) };
}

function members(rows, picker) {
  const result = {};
  for (const m of rows) {
    const boxes = (result[m.accountId] ??= {});
    if (picker) (boxes[m.mailbox] ??= []).push(m.uid);
    else {
      const box = (boxes[m.mailbox] ??= { uids: [], unread: 0 });
      box.uids.push(m.uid);
      if (unread(m)) box.unread++;
    }
  }
  return result;
}

function sorted(rows, def) {
  const key = (m) => lower(def.sort === 'sender' ? address(m.from) : m.subject);
  const direction = def.direction === 'asc' ? 1 : -1;
  return rows.sort(
    (a, b) =>
      direction *
      ((['subject', 'sender'].includes(def.sort) && key(a).localeCompare(key(b))) ||
        Date.parse(a.date) - Date.parse(b.date)),
  );
}

// The rest of the conversations of `hits`, as the daemon's `threadRows`.
function conversationsOf(hits, rows) {
  const chain = (m) => [m.messageId, m.inReplyTo, ...(m.references || [])].filter(Boolean);
  const listed = new Set(hits.map((m) => m.messageId));
  const ids = new Set(hits.flatMap((m) => [m.accountId + m.messageId, ...chain(m).map((id) => m.accountId + id)]));
  return rows.filter(
    (m) =>
      !listed.has(m.messageId) &&
      !['Trash', 'Junk', 'Spam', 'Drafts'].includes(m.mailbox) &&
      chain(m).some((id) => ids.has(m.accountId + id)),
  );
}

export function withViews(backend) {
  const rpc = (method, params = {}) => backend.invoke('daemon_rpc', { method, params });
  return {
    ...backend,
    async invoke(command, args = {}) {
      const { method, params: p = {} } = args;
      if (globalThis.__MV_PHONE__) {
        const operation = command === 'daemon_rpc' ? method : command;
        const request = command === 'daemon_rpc' ? p : args;
        if (operation === 'mail_search_start') return phoneSearch(backend, request);
        if (operation === 'mail_search_cancel') return cancelPhoneSearch(backend, request.searchId);
      }
      if (command !== 'daemon_rpc') return backend.invoke(command, args);
      if (['views.save', 'views.delete', 'views.reorder'].includes(method)) {
        const result = await backend.invoke(command, args);
        await backend.invoke('demo_emit_event', { event: 'demo:state', payload: { type: 'views' } });
        return result;
      }
      if (
        ![
          'views.evaluate',
          'views.hidden_members',
          'views.picker_members',
          'views.counts',
          'views.folders',
          'views.senders',
          'views.keywords',
          'views.keyword_detail',
          'views.suggest_terms',
          'views.suggest_senders',
          'search.suggest',
        ].includes(method)
      )
        return backend.invoke(command, args);

      // The first-account and Free profiles expose only connected accounts.
      // The fixture bundle still carries sample messages for every provider.
      const { accounts: connected } = await backend.invoke('accounts.list');
      const fallback = connected.map((a) => ({ accountId: a.id, address: a.email }));
      const accounts = new Map(
        (p.accounts?.length ? p.accounts : fallback).map((item) => {
          const account =
            typeof item === 'string'
              ? fallback.find((a) => a.accountId === item) || { accountId: item }
              : item;
          return [
            account.accountId,
            {
              ...account,
              own: new Set([account.address, ...(account.aliases || [])].filter(Boolean).map(lower)),
            },
          ];
        }),
      );
      const rows = backend
        .snapshot()
        .messages.filter((m) => accounts.has(m.accountId) && (m.serverPresent || m.vaultPresent));
      if (globalThis.__MV_PHONE__ && method === 'search.suggest') {
        const index = await phoneIndex(backend, rows);
        return suggestions([...index.values()], accounts, p, method);
      }
      if (method.includes('.suggest')) return suggestions(rows, accounts, p, method);
      if (method === 'views.keywords') return keywords(rows, p);
      if (method === 'views.keyword_detail') return keywordDetail(rows, accounts, p.term);

      const saved = p.def ? [] : await rpc('views.list');
      const def = p.def || saved.find((v) => v.id === p.viewId)?.def;
      const defs = def ? [def] : saved.map((v) => v.def);
      const items = rows.map(({ accountId, mailbox, uid, messageId }) => ({
        accountId,
        mailbox,
        uid,
        messageId,
      }));
      const tags = defs.some((d) => d.tags?.length) ? (await rpc('tags.for_messages', { items })).tags : [];
      const fields = defs.some((d) => d.fields?.length) ? (await rpc('fields.values', { items })).values : [];
      const phone =
        globalThis.__MV_PHONE__ && defs.some((d) => d.search) ? await phoneIndex(backend, rows) : null;
      const select = (d) => rows.filter(predicate(d, accounts, p.folder, tags, fields, phone));
      if (['views.evaluate', 'views.senders', 'views.folders'].includes(method)) {
        if (!def) return { available: false, reason: 'unavailable' };
        if (method === 'views.senders') {
          const hits = select({ ...def, senders: [], excludeSenders: [], notFromMe: false });
          return { available: true, senders: sendersOf(hits, accounts).slice(0, p.limit ?? 20) };
        }
        const hits = sorted(select(def), def);
        if (method === 'views.folders') return foldersOf(hits, accounts);
        return {
          available: true,
          total: hits.length,
          rows: hits.slice(0, p.limit ?? 500),
          threadRows: conversationsOf(hits, rows),
          ...(p.members && {
            members: hits.map(({ accountId, mailbox, uid, messageId, source }) => ({
              accountId,
              mailbox,
              uid,
              messageId,
              source,
            })),
          }),
        };
      }
      const result = {};
      const hidden = new Set();
      for (const view of saved) {
        const hits = select(view.def);
        if (method === 'views.hidden_members') {
          for (const m of hits) {
            const ids =
              p.viewIdsByMailbox?.[m.accountId]?.[m.mailbox] ??
              p.viewIdsByAccount?.[m.accountId] ??
              p.viewIds;
            if (ids == null || ids.includes(view.id)) hidden.add(m);
          }
        } else if (method === 'views.picker_members') result[view.id] = members(hits, true);
        else
          result[view.id] = p.unread
            ? { total: hits.length, unread: hits.filter(unread).length }
            : hits.length;
      }
      if (method === 'views.counts') return result;
      return {
        available: true,
        members: method === 'views.hidden_members' ? members(hidden, false) : result,
      };
    },
  };
}
