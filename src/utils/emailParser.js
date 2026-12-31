import { normalizeMessageId, parseReferenceList, buildReplyHeaders, computeReplyRecipients } from './replyPolicy';
export { normalizeMessageId, parseReferenceList, buildReplyHeaders, computeReplyRecipients };
/**
 * Email Parser Utilities for Chat View
 * Provides functions for grouping, parsing, and cleaning email content
 */

import { formatTime, formatDateOnly, formatDateLong, formatWeekdayShort } from './dateFormat.js';
// `t` was used below without ever being imported. A free identifier is a global
// to the bundler, so the build stayed silent and it only surfaced at runtime as
// `ReferenceError: Can't find variable: t` — inside render, which the error
// boundary turned into "Something went wrong. Please restart the app."
import { t as tr } from '../i18n/index.js';
import { ownAddressSet, isOwnAddress } from './ownAddresses.js';
import { textPartText } from './previewText.js';
import { NO_SUBJECT } from './noSubject.js';
import { firstLetter } from './firstLetter.js';

/**
 * Normalize the caller's identity argument to a Set of identities.
 * An account sends under more than one address (its default From and every
 * alias, see ownAddresses.js), so every "is this mine?" check takes a string
 * OR a list, and probes the Set through isOwnAddress, never `.has` on a raw
 * address: Gmail entries are dot- and plus-folded.
 */
export function identitySet(userEmail) {
  return ownAddressSet(userEmail);
}

/**
 * Get the correspondent (the "other party") from an email
 * If email is from user, return the "to" address; otherwise return "from"
 */
export function getCorrespondent(email, userEmail) {
  const fromAddress = email.from?.address?.toLowerCase() || '';
  const identities = identitySet(userEmail);

  // Helper: clean up display name — strip quotes/escapes, if it's an email use local part
  const cleanName = (name, address) => {
    if (!name) return address || 'Unknown';
    // Strip paired surrounding quotes (e.g. "John Doe" → John Doe), then unescape inner quotes
    let cleaned = name;
    if (/^".*"$/.test(cleaned)) cleaned = cleaned.slice(1, -1);
    cleaned = cleaned.replace(/\\"/g, '"').trim();
    if (!cleaned) return address || 'Unknown';
    if (cleaned.includes('@')) return (address || cleaned).split('@')[0];
    return cleaned;
  };

  // If the email is from the user, the correspondent is the recipient
  if (isOwnAddress(fromAddress, identities)) {
    const to = email.to?.[0];
    return {
      email: to?.address?.toLowerCase() || '',
      name: cleanName(to?.name, to?.address)
    };
  }

  // Otherwise, the correspondent is the sender
  return {
    email: fromAddress,
    name: cleanName(email.from?.name, email.from?.address)
  };
}

/**
 * Group emails by correspondent
 * Returns a Map of correspondent email -> conversation data
 */
export function groupByCorrespondent(emails, userEmail) {
  const groups = new Map();

  for (const email of emails) {
    const correspondent = getCorrespondent(email, userEmail);
    const key = correspondent.email;

    if (!key) continue;

    if (!groups.has(key)) {
      groups.set(key, {
        email: correspondent.email,
        name: correspondent.name,
        emails: [],
        unreadCount: 0,
        lastMessage: null
      });
    }

    const group = groups.get(key);
    group.emails.push(email);

    // Update name if we have a better one (prefer real display names over email-derived names)
    if (correspondent.name && !correspondent.name.includes('@')) {
      const currentIsWeak = group.name.includes('@') || !group.name.includes(' ');
      const newIsStrong = correspondent.name.includes(' ');
      if (currentIsWeak && newIsStrong) {
        group.name = correspondent.name;
      }
    }

    // Count unread
    if (!email.flags?.includes('\\Seen')) {
      group.unreadCount++;
    }

    // Track last message
    const emailDate = new Date(email.date || email.internalDate || 0);
    if (!group.lastMessage || emailDate > new Date(group.lastMessage.date)) {
      group.lastMessage = {
        subject: email.subject || NO_SUBJECT,
        preview: getPreview(email),
        date: email.date || email.internalDate
      };
    }
  }

  // Sort emails within each group by date
  for (const group of groups.values()) {
    group.emails.sort((a, b) => {
      const dateA = new Date(a.date || a.internalDate || 0);
      const dateB = new Date(b.date || b.internalDate || 0);
      return dateA - dateB; // Oldest first for chat view
    });
  }

  return groups;
}

/**
 * A display-friendly name for one address.
 * If the display name is just the email address, returns the local part (before @) instead.
 */
function addressDisplayName(addr) {
  let rawName = addr?.name || '';
  let name = /^".*"$/.test(rawName) ? rawName.slice(1, -1) : rawName;
  name = name.replace(/\\"/g, '"').trim();
  const address = addr?.address || '';
  if ((!name && !address) || isMissingSender(addr)) return tr('settings.cleanup.unknown');
  if (!name) return address;
  // If name looks like an email address (contains @), use the local part from the actual address instead
  if (name.includes('@')) return address.split('@')[0] || name;
  return name;
}

/** Get a display-friendly sender name from an email. */
export function getSenderName(email) {
  return addressDisplayName(email?.from);
}

/** The parsers' stand-in for a missing From (`is_missing_sender` in src-core): the whole of it, since a sender can write either half. */
export const isMissingSender = (from) => from?.name === 'Unknown' && from.address === 'unknown@unknown.com';

/** The From of a header line, "Name <address>": a missing sender by word, never the stand-in's address. `mask(value, kind)` is the privacy mask. */
export function senderLine(from, mask = value => value) {
  if (from && typeof from === 'string') return from;
  const { name, address } = from || {};
  if ((!name && !address) || isMissingSender(from)) return tr('settings.cleanup.unknown');
  return name ? `${mask(name, 'name')} <${mask(address || '', 'email')}>` : mask(address, 'email');
}

/** The name a chat goes by (`getCorrespondent`). */
export function correspondentName({ name, email }) {
  return isMissingSender({ name, address: email }) ? tr('settings.cleanup.unknown') : name;
}

/** A sender whose address is worth showing beside the name. */
export function hasDistinctSenderName(email) {
  const { name, address } = email?.from || {};
  return !!name && name !== address && !isMissingSender(email.from);
}

/**
 * Every address a list row names: all recipients (To, then Cc) in an outgoing
 * folder, the sender everywhere else. A message with no recipient at all falls
 * back to the sender — a row with a "To:" and no name after it reads as a
 * rendering fault. Recipients are deduped on their address, case aside.
 */
export function getRowParties(email, { outgoing } = {}) {
  if (!outgoing) return email?.from ? [email.from] : [];
  const seen = new Set();
  const parties = [];
  for (const addr of [...(email?.to || []), ...(email?.cc || [])]) {
    const key = addr?.address?.toLowerCase() || '';
    if (!addr || (key && seen.has(key))) continue;
    seen.add(key);
    parties.push(addr);
  }
  return parties.length ? parties : (email?.from ? [email.from] : []);
}

/** The first party of a row: what a single-name consumer reads. */
export function getRowParty(email, opts) {
  return getRowParties(email, opts)[0] || null;
}

export function getRowPartyName(email, opts) {
  return addressDisplayName(getRowParty(email, opts));
}

/** A display-friendly name for one address a row names. */
export function partyDisplayName(addr) {
  return addressDisplayName(addr);
}

/** The distinct names of `parties`, one per address. */
export function partyNames(parties) {
  const byKey = new Map();
  for (const party of parties || []) {
    const key = party?.address?.toLowerCase() || party?.name || '';
    if (!byKey.has(key)) byKey.set(key, partyDisplayName(party));
  }
  return [...byKey.values()];
}

const stampPart = v => (v == null || v === false ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * What a list row paints that its `email` identity cannot say. The derivation
 * (deriveDisplayRows) and the verdict scans write isLocal / isArchived / source
 * and the alert marks onto the store's OWN email objects in place, so memo sees
 * the same object and bails over a changed row. This string is that change made
 * visible: equal while nothing the row paints moved, different the moment it
 * did. Takes a message, or a thread (`emails`), whose stamp covers every member.
 */
export function rowStamp(row) {
  const one = e => [
    e?.isLocal, e?.isArchived, e?.source, (e?.flags || []).join(','),
    e?._linkAlert, e?._senderAlert, e?._replyToMismatch, e?._trackerInfo,
  ].map(stampPart).join('|');
  return row?.emails ? row.emails.map(one).join(';') : one(row);
}

/**
 * Carry the previous thread objects over a rebuild. buildThreads mints every
 * thread afresh, so after any flag flip or sync batch every row's `thread` prop
 * was a new object and the whole visible list repainted. A thread whose
 * members, newest message and unread count are all unchanged keeps its old
 * object; only a thread that really changed (or arrived) takes the new one.
 * Order is the new map's.
 */
export function reconcileThreads(prev, next) {
  if (!prev || !prev.size) return next;
  const out = new Map();
  for (const [id, thread] of next) {
    const old = prev.get(id);
    const same = old
      && old.emails.length === thread.emails.length
      && old.lastEmail === thread.lastEmail
      && old.unreadCount === thread.unreadCount
      && old.emails.every((e, i) => e === thread.emails[i]);
    out.set(id, same ? old : thread);
  }
  return out;
}

/**
 * Get a preview snippet from an email
 */
export function getPreview(email, maxLength = 50) {
  const text = textPartText(email.text || email.textBody || email.snippet || '');
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;
  return cleaned.substring(0, maxLength) + '...';
}

/**
 * Normalize subject for thread grouping
 * Strips Re:, Fwd:, FW:, RE: prefixes
 * Results are memoized to avoid redundant regex work across multiple code paths.
 */
const _normalizeSubjectCache = new Map();
export function normalizeSubject(subject) {
  if (!subject) return NO_SUBJECT;
  const cached = _normalizeSubjectCache.get(subject);
  if (cached !== undefined) return cached;

  const prefix = /^(re:|fwd:|fw:|re\[\d+\]:)\s*/i;
  let result = subject.trim();
  let prev;
  do {
    prev = result;
    result = result.replace(prefix, '').trim();
  } while (result !== prev);
  const normalized = result || NO_SUBJECT;

  // Cap cache size to avoid unbounded growth
  if (_normalizeSubjectCache.size > 50000) _normalizeSubjectCache.clear();
  _normalizeSubjectCache.set(subject, normalized);
  return normalized;
}

/**
 * Group emails by normalized subject within a conversation
 */
export function groupByTopic(emails) {
  const topics = new Map();

  for (const email of emails) {
    const normalizedSubject = normalizeSubject(email.subject);

    if (!topics.has(normalizedSubject)) {
      topics.set(normalizedSubject, {
        subject: normalizedSubject,
        originalSubject: email.subject || NO_SUBJECT,
        emails: [],
        dateRange: { start: null, end: null }
      });
    }

    const topic = topics.get(normalizedSubject);
    topic.emails.push(email);

    // Update date range
    const emailDate = new Date(email.date || email.internalDate || 0);
    if (!topic.dateRange.start || emailDate < topic.dateRange.start) {
      topic.dateRange.start = emailDate;
    }
    if (!topic.dateRange.end || emailDate > topic.dateRange.end) {
      topic.dateRange.end = emailDate;
    }
  }

  // Sort emails within each topic by date (oldest first for chat)
  for (const topic of topics.values()) {
    topic.emails.sort((a, b) => {
      const dateA = new Date(a.date || a.internalDate || 0);
      const dateB = new Date(b.date || b.internalDate || 0);
      return dateA - dateB;
    });
  }

  return topics;
}

/**
 * Groups emails by sender address, then by normalized subject within each sender.
 * Returns an array of sender objects sorted by most recent email (descending).
 */
export function groupBySender(emails, userEmail) {
  if (!emails || emails.length === 0) return [];

  // When userEmail provided, use threading + correspondent-based grouping
  if (userEmail) {
    const threads = buildThreads(emails);
    const senderMap = new Map();

    for (const [, thread] of threads) {
      // Determine correspondent from the thread's emails
      // Use the first non-user email to find the external party
      let correspondent = null;
      const identities = identitySet(userEmail);
      for (const email of thread.emails) {
        const c = getCorrespondent(email, userEmail);
        if (c.email && !isOwnAddress(c.email, identities)) {
          correspondent = c;
          break;
        }
      }
      if (!correspondent) {
        correspondent = getCorrespondent(thread.emails[0], userEmail);
      }

      const corrAddr = correspondent.email;
      if (!senderMap.has(corrAddr)) {
        senderMap.set(corrAddr, { senderEmail: corrAddr, senderName: correspondent.name, topics: [] });
      }
      const group = senderMap.get(corrAddr);
      if (correspondent.name && correspondent.name !== corrAddr.split('@')[0]) {
        group.senderName = correspondent.name;
      }

      // Build topic from thread — sort chronologically (oldest first) for conversation flow
      const topicEmails = [...thread.emails].sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
      const participants = new Set();
      let lastDate = null;
      let unreadCount = 0;

      for (const email of topicEmails) {
        const from = (email.from?.address || '').toLowerCase().trim();
        if (from) participants.add(from);
        if (email.to) {
          for (const r of email.to) {
            const addr = (r?.address || '').toLowerCase().trim();
            if (addr) participants.add(addr);
          }
        }
        const emailDate = email.date ? new Date(email.date) : null;
        if (emailDate && (!lastDate || emailDate > lastDate)) lastDate = emailDate;
        if (!email._fromSentFolder && !email.flags?.includes('\\Seen')) unreadCount++;
      }

      group.topics.push({
        // One topic per thread, so the row key must be the thread — several
        // threads from one sender can normalise to the same subject.
        topicId: thread.threadId,
        subject: normalizeSubject(thread.subject),
        originalSubject: thread.subject || topicEmails[0]?.subject || NO_SUBJECT,
        emails: topicEmails,
        participants: Array.from(participants),
        lastDate,
        unreadCount,
      });
    }

    // Build result with sorted topics and aggregated stats
    const result = [];
    for (const [senderEmail, group] of senderMap) {
      group.topics.sort((a, b) => (b.lastDate || 0) - (a.lastDate || 0));

      let senderUnread = 0;
      let senderLastDate = null;
      let totalEmails = 0;
      for (const topic of group.topics) {
        senderUnread += topic.unreadCount;
        totalEmails += topic.emails.length;
        if (topic.lastDate && (!senderLastDate || topic.lastDate > senderLastDate)) {
          senderLastDate = topic.lastDate;
        }
      }

      result.push({
        senderEmail,
        senderName: group.senderName,
        unreadCount: senderUnread,
        totalEmails,
        lastDate: senderLastDate,
        topics: group.topics,
      });
    }

    result.sort((a, b) => (b.lastDate || 0) - (a.lastDate || 0));
    return result;
  }

  // Fallback: original logic when no userEmail (backward compat)
  const senderMap = new Map();
  for (const email of emails) {
    const fromAddr = (email.from?.address || '').toLowerCase().trim();
    const fromName = email.from?.name || fromAddr.split('@')[0] || '';
    if (!senderMap.has(fromAddr)) {
      senderMap.set(fromAddr, { senderEmail: fromAddr, senderName: fromName, emails: [] });
    }
    senderMap.get(fromAddr).emails.push(email);
    if (fromName && fromName !== fromAddr.split('@')[0]) {
      senderMap.get(fromAddr).senderName = fromName;
    }
  }

  const result = [];
  for (const [senderEmail, senderData] of senderMap) {
    const topicMap = new Map();
    for (const email of senderData.emails) {
      const normSubj = normalizeSubject(email.subject);
      if (!topicMap.has(normSubj)) {
        topicMap.set(normSubj, {
          // This path really is one topic per normalised subject, so the
          // subject is already the topic's identity within the sender.
          topicId: normSubj,
          subject: normSubj,
          originalSubject: email.subject || NO_SUBJECT,
          emails: [],
          participants: new Set(),
          lastDate: null,
          unreadCount: 0,
        });
      }
      const topic = topicMap.get(normSubj);
      topic.emails.push(email);

      const from = (email.from?.address || '').toLowerCase().trim();
      if (from) topic.participants.add(from);
      if (email.to) {
        for (const recipient of email.to) {
          const addr = (recipient?.address || '').toLowerCase().trim();
          if (addr) topic.participants.add(addr);
        }
      }

      const emailDate = email.date ? new Date(email.date) : null;
      if (emailDate && (!topic.lastDate || emailDate > topic.lastDate)) {
        topic.lastDate = emailDate;
      }

      if (!email.flags?.includes('\\Seen')) {
        topic.unreadCount++;
      }
    }

    const topics = [];
    for (const [, topic] of topicMap) {
      topic.emails.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
      topic.participants = Array.from(topic.participants);
      topics.push(topic);
    }

    topics.sort((a, b) => (b.lastDate || 0) - (a.lastDate || 0));

    let senderUnread = 0;
    let senderLastDate = null;
    for (const topic of topics) {
      senderUnread += topic.unreadCount;
      if (topic.lastDate && (!senderLastDate || topic.lastDate > senderLastDate)) {
        senderLastDate = topic.lastDate;
      }
    }

    result.push({
      senderEmail,
      senderName: senderData.senderName,
      unreadCount: senderUnread,
      lastDate: senderLastDate,
      topics,
    });
  }

  result.sort((a, b) => (b.lastDate || 0) - (a.lastDate || 0));
  return result;
}

/**
 * Canonical form of a Message-ID: trimmed, bracketed, or null.
 *
 * IMAP envelopes, Maildir headers and the local index disagree about brackets,
 * and an id that differs from its twin only by `<>` splits a conversation.
 */
/**
 * Threading headers for a reply to `parent`, per RFC 5322 §3.6.4: In-Reply-To
 * is the parent's Message-ID; References is the parent's own References chain
 * PLUS that id.
 *
 * Sending only the parent's id throws away the conversation's history. The
 * other client then extends the truncated chain faithfully, so its answer roots
 * at our reply instead of the original — which is how one thread became three,
 * one per reply.
 */
/**
 * Split a comma-separated recipient line into trimmed entries, ignoring
 * commas inside quoted display names ("Doe, John" <j@d.com>) and inside
 * angle brackets. Empty segments (trailing/double commas) are dropped.
 */
export function splitRecipients(raw) {
  if (!raw) return [];
  const out = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && inQuotes) {
      current += ch + (raw[i + 1] || '');
      i++;
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === '<' && !inQuotes) inAngle = true;
    else if (ch === '>' && !inQuotes) inAngle = false;
    if (ch === ',' && !inQuotes && !inAngle) {
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/**
 * Reply recipients for `mode` ('reply' | 'replyAll'), aware of the user's own
 * identities. Replying to your own message (from Sent, or a self-copy) must
 * target the people you wrote to, not you; reply-all must never re-add any of
 * your own aliases.
 */
/**
 * Synthetic id for a message that carries no Message-ID. Never referenced.
 *
 * A uid is only unique within one mailbox, and the INBOX list threads INBOX and
 * Sent together: without the mailbox, a header-less INBOX message and a Sent one
 * sharing a uid got one id and were pulled into one thread.
 */
function fallbackId(email) {
  const mailbox = email._mailbox || (email._fromSentFolder ? 'sent' : '');
  return `uid-${email._accountId || ''}:${mailbox}:${email.uid}`;
}

/** A message's own Message-ID in canonical form (camelCase or snake_case). */
function ownMessageId(email) {
  return normalizeMessageId(email.messageId || email.message_id);
}

/**
 * One message's ancestry, oldest first and ending in the message itself:
 * References, then In-Reply-To (the direct parent), then its own id.
 */
function ancestryChain(email) {
  const chain = parseReferenceList(email.references);
  for (const id of parseReferenceList(email.inReplyTo || email.in_reply_to)) {
    if (!chain.includes(id)) chain.push(id);
  }
  const own = ownMessageId(email) || fallbackId(email);
  if (!chain.includes(own)) chain.push(own);
  return chain;
}

/**
 * Build email threads using RFC 2822 header chains (References, In-Reply-To)
 * with normalized subject as fallback.
 *
 * Algorithm (simplified JWZ):
 * 1. Index all emails by Message-ID
 * 2. Link emails via References/In-Reply-To chains to find thread roots
 * 3. Fall back to normalized subject for emails without threading headers
 * 4. Return a Map of threadId → thread object
 *
 * @param {Array} emails - email objects with messageId, inReplyTo, references fields
 * @param {{ subjectFallback?: boolean }} options - disable for RFC-only grouping
 * @returns {Map<string, { threadId, subject, emails[], lastDate, participants, unreadCount }>}
 */
export function buildThreads(emails, { subjectFallback = true } = {}) {
  if (!emails || emails.length === 0) return new Map();

  // Step 1: union every id a message names — its own, its In-Reply-To and its
  // whole References chain — so one conversation is one set.
  //
  // Taking `references[0]` as the thread root (what this did before) trusts
  // every client to send the full chain. A reply carrying only its parent's id
  // — MailVault's own did, see buildReplyHeaders — roots at the parent rather
  // than the conversation, and the answer to THAT reply extends the truncated
  // chain, so each reply splits off a new thread. Union-find joins a chain from
  // either end, which also heals the messages already sitting on the server.
  const parent = new Map(); // id → parent id
  const add = (id) => { if (!parent.has(id)) parent.set(id, id); return id; };
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = id;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(add(a));
    const rb = find(add(b));
    if (ra !== rb) parent.set(rb, ra);
  };

  const chains = new Map();      // email → ancestry chain
  const hasAncestor = new Set(); // ids some chain names as a descendant

  for (const email of emails) {
    const chain = ancestryChain(email);
    chains.set(email, chain);
    add(chain[0]);
    for (let i = 1; i < chain.length; i++) {
      hasAncestor.add(chain[i]);
      union(chain[0], chain[i]);
    }
  }

  // Step 2: name each conversation after its root — the one id no chain calls a
  // descendant. Ties and reference cycles fall back to the oldest message, then
  // to the id itself, so the same emails always produce the same threadId
  // whatever order they arrive in.
  const emailById = new Map();
  for (const email of emails) {
    const id = ownMessageId(email) || fallbackId(email);
    if (!emailById.has(id)) emailById.set(id, email);
  }
  const ts = (id) => {
    const e = emailById.get(id);
    if (!e) return Infinity; // referenced but not in our set — never the root we show
    const d = new Date(e.date || e.internalDate || 0).getTime();
    return Number.isNaN(d) ? Infinity : d;
  };

  const componentIds = new Map(); // representative → id[]
  for (const id of parent.keys()) {
    const rep = find(id);
    if (!componentIds.has(rep)) componentIds.set(rep, []);
    componentIds.get(rep).push(id);
  }

  const rootOf = new Map(); // representative → threadId
  for (const [rep, ids] of componentIds) {
    const roots = ids.filter(id => !hasAncestor.has(id));
    const pool = roots.length > 0 ? roots : ids;
    let best = pool[0];
    for (const id of pool) {
      if (ts(id) < ts(best) || (ts(id) === ts(best) && id < best)) best = id;
    }
    rootOf.set(rep, best);
  }

  // Step 4: Group emails by thread ID
  const threadGroups = new Map(); // threadId → email[]
  for (const email of emails) {
    const threadId = rootOf.get(find(chains.get(email)[0]));
    if (!threadGroups.has(threadId)) {
      threadGroups.set(threadId, []);
    }
    threadGroups.get(threadId).push(email);
  }

  // Step 5: Subject-based fallback — merge single-email "threads" with matching subjects
  // Scoped per account so emails from different accounts never merge by subject alone.
  // Only reply-like orphans (subject carried a Re:/Fwd: prefix) may merge — bare-subject
  // automated mail (digests, contact-form bots) reuses identical subjects across
  // unrelated messages, and merging those built giant fake threads (JWZ/Gmail rule).
  // A subject alone is weak evidence, so an orphan only joins a thread holding a
  // message within SUBJECT_MERGE_WINDOW_MS of it: a years-old "Fw: contract"
  // otherwise opened as the first message of a new, unrelated "contract" mail.
  const REPLY_PREFIX = /^(re:|fwd:|fw:|re\[\d+\]:)/i;
  const SUBJECT_MERGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
  const emailTime = (e) => {
    const d = new Date(e.date || e.internalDate || 0).getTime();
    return Number.isNaN(d) ? 0 : d;
  };
  const subjectKey = (e) => `${e._accountId || ''}\0${normalizeSubject(e.subject)}`;

  const mergedGroups = new Map();
  if (!subjectFallback) {
    for (const [threadId, threadEmails] of threadGroups) {
      mergedGroups.set(threadId, [...threadEmails]);
    }
  } else {
    const orphans = []; // [threadId, email][] — single-email threads without RFC headers
    const candidates = new Map(); // "accountId\0subject" → threadId[]
    const addCandidate = (key, threadId) => {
      if (!candidates.has(key)) candidates.set(key, []);
      candidates.get(key).push(threadId);
    };

    for (const [threadId, threadEmails] of threadGroups) {
      const email = threadEmails[0];
      // Chain length 1 means the message named no ancestor at all.
      const hasRfcHeaders = chains.get(email).length > 1;
      const isReplyLike = REPLY_PREFIX.test((email.subject || '').trim());

      if (threadEmails.length === 1 && !hasRfcHeaders && isReplyLike) {
        orphans.push([threadId, email]);
      } else {
        mergedGroups.set(threadId, [...threadEmails]);
        addCandidate(subjectKey(email), threadId);
      }
    }

    // Second pass, oldest first so the result is order-independent: each orphan
    // joins the same-subject thread nearest to it in time, if one is near enough.
    orphans.sort((a, b) => emailTime(a[1]) - emailTime(b[1]));
    for (const [threadId, email] of orphans) {
      const key = subjectKey(email);
      const t = emailTime(email);
      let best = null;
      let bestGap = Infinity;
      for (const candidateId of candidates.get(key) || []) {
        for (const member of mergedGroups.get(candidateId)) {
          const gap = Math.abs(emailTime(member) - t);
          if (gap < bestGap) { bestGap = gap; best = candidateId; }
        }
      }

      if (best !== null && bestGap <= SUBJECT_MERGE_WINDOW_MS) {
        mergedGroups.get(best).push(email);
      } else {
        // Nothing near: this orphan seeds its own thread for later orphans
        mergedGroups.set(threadId, [email]);
        addCandidate(key, threadId);
      }
    }
  }

  // Step 6: Build thread objects
  const threads = new Map();

  // Pre-parse dates once for all emails to avoid repeated new Date() in sort comparators
  const dateCache = new Map();
  const getDate = (email) => {
    let d = dateCache.get(email);
    if (d === undefined) {
      d = new Date(email.date || email.internalDate || 0).getTime();
      dateCache.set(email, d);
    }
    return d;
  };

  for (const [threadId, threadEmails] of mergedGroups) {
    // Sort by date ascending (oldest first)
    threadEmails.sort((a, b) => getDate(a) - getDate(b));

    const lastEmail = threadEmails[threadEmails.length - 1];
    const firstEmail = threadEmails[0];
    const lastDate = new Date(getDate(lastEmail));

    // Collect unique participants
    const participantSet = new Set();
    for (const e of threadEmails) {
      if (e.from?.address) participantSet.add(e.from.address.toLowerCase());
      if (e.to) {
        for (const to of e.to) {
          if (to.address) participantSet.add(to.address.toLowerCase());
        }
      }
    }

    // Count unread
    const unreadCount = threadEmails.filter(e => !e._contextOnly && !e.flags?.includes('\\Seen')).length;

    const subject = normalizeSubject(firstEmail.subject);

    threads.set(threadId, {
      threadId,
      subject,
      originalSubject: firstEmail.subject || NO_SUBJECT,
      emails: threadEmails,
      lastDate,
      lastEmail,
      participants: Array.from(participantSet),
      unreadCount,
      messageCount: threadEmails.length,
      dateRange: {
        start: new Date(getDate(firstEmail)),
        end: lastDate
      }
    });
  }

  return threads;
}

/**
 * Incrementally update an existing thread map with added/removed emails.
 *
 * Threading is a property of the whole set — one arriving message can bridge
 * two threads that already exist — so this rebuilds from the resulting emails
 * instead of placing each new message on its own.
 *
 * @param {Map} existingThreads - previous buildThreads() result
 * @param {Array} newEmails - emails to add
 * @param {Set} removedUids - UIDs to remove
 * @param {Array} allEmails - full current email list
 * @returns {Map} updated threads map
 */
export function updateThreads(existingThreads, newEmails, removedUids, allEmails) {
  if (newEmails.length === 0 && removedUids.size === 0) return existingThreads;

  // Compound identity: a UID means nothing outside its account.
  const byKey = new Map();
  for (const email of [...(allEmails || []), ...newEmails]) {
    byKey.set(`${email._accountId || ''}\0${email.uid}`, email);
  }

  return buildThreads([...byKey.values()].filter(e => !removedUids.has(e.uid)));
}

/**
 * The messages a thread row acts on: the ones that live in the folder on
 * screen.
 *
 * An INBOX list threads over INBOX + Sent (getChatEmails) so a conversation
 * reads whole, but a row's checkbox and its 3-dot menu act by bare UID against
 * the active mailbox — and a UID only names a message inside one mailbox.
 * Handing them a merged Sent copy spends an INBOX UID on a message that only
 * exists in Sent, and inflates the selection with rows the user never saw here
 * (two checked rows reported "11 selected (4 conversations)").
 *
 * A thread that is nothing but Sent copies — a conversation you started that
 * got no reply — keeps them: they are all the row has to act on, and they are
 * exactly what it renders.
 *
 * A saved view's threads hold mail the view does not find (`_contextOnly`,
 * searchRows.js): shown with the conversation, never acted on by its row.
 *
 * @param {Array} emails - a thread's messages
 * @returns {Array} the subset the row represents in the current folder
 */
export function threadRowMembers(emails) {
  const inFolder = (emails || []).filter(e => !e._fromSentFolder && !e._contextOnly);
  return inFolder.length ? inFolder : (emails || []);
}

/**
 * The message whose custody a thread row shows: its newest message, unless that
 * is a Sent copy merged in for context (threadRowMembers), then the newest of
 * the messages the row stands for. Sent is often not in the vault, so your own
 * reply would read "On the server, not in your vault" on an Inbox thread the
 * vault holds whole.
 */
export function threadCustodyEmail(thread) {
  const last = thread?.lastEmail;
  if (!last || !(last._fromSentFolder || last._contextOnly)) return last || null;
  const members = threadRowMembers(thread.emails);
  if (!members.length || members.includes(last)) return last;
  return members.reduce((a, b) => (new Date(b.date) >= new Date(a.date) ? b : a));
}

/**
 * The messages a shift-click ticks: every row from the anchor's to the
 * clicked one's, both included, in the order the list draws them. A thread
 * row stands for its threadRowMembers. Null when either end is not in `rows`.
 *
 * @param {Array} rows - the list's display rows ({ type, email } / { type: 'thread', thread })
 * @param {string} anchorKey - selection key of the last ticked (or open) message
 * @param {string} targetKey - selection key of the message just clicked
 * @param {Function} keyOf - email => selection key
 */
export function emailsInRowRange(rows, anchorKey, targetKey, keyOf) {
  const members = r => (r.type === 'thread' ? threadRowMembers(r.thread.emails) : [r.email]);
  const at = key => rows.findIndex(r => members(r).some(e => keyOf(e) === key));
  const a = at(anchorKey), b = at(targetKey);
  if (a < 0 || b < 0) return null;
  return rows.slice(Math.min(a, b), Math.max(a, b) + 1).flatMap(members);
}

/**
 * Signature patterns to detect and strip
 */
const SIGNATURE_PATTERNS = [
  /^--\s*$/m,                               // RFC standard "--"
  /^_{3,}/m,                                // Underscore lines
  /^-{3,}/m,                                // Dash lines
  /^Sent from my (iPhone|iPad|Android|Galaxy|Pixel|Samsung)/im,
  /^Get Outlook for (iOS|Android|Mac|Windows)/im,
  /^Sent from Mail for Windows/im,
  /^Sent from Yahoo Mail/im,
  /^Sent from AOL Mobile Mail/im,
];

/**
 * Strip email signature from text body
 */
export function stripSignature(text) {
  if (!text) return '';

  let result = text;
  let minIndex = result.length;

  // Find the earliest signature delimiter
  for (const pattern of SIGNATURE_PATTERNS) {
    const match = result.match(pattern);
    if (match && match.index < minIndex) {
      minIndex = match.index;
    }
  }

  // Also check for common sign-offs followed by a name
  const signOffPatterns = [
    /^(Best|Kind|Warm)?\s*(Regards|Wishes),?\s*\n/im,
    /^Thanks?,?\s*\n/im,
    /^Cheers,?\s*\n/im,
    /^Sincerely,?\s*\n/im,
    /^Thank you,?\s*\n/im,
  ];

  for (const pattern of signOffPatterns) {
    const match = result.match(pattern);
    if (match && match.index < minIndex) {
      // Only use if it's in the last third of the message
      if (match.index > result.length * 0.5) {
        minIndex = match.index;
      }
    }
  }

  if (minIndex < result.length) {
    result = result.substring(0, minIndex).trim();
  }

  return result;
}

/**
 * Quote patterns to detect and strip
 */
const QUOTE_PATTERNS = [
  /^On .+wrote:\s*$/im,                      // "On [date] [person] wrote:"
  /^-{5,}Original Message-{5,}/im,          // Outlook style
  /^From:\s*.+\nSent:\s*.+\nTo:\s*.+/im,    // Email headers in body
  /^_{5,}\nFrom:\s*/im,                      // Underscore + From
];

/**
 * Strip quoted previous messages from text
 */
export function stripQuotedContent(text) {
  if (!text) return '';

  let result = text;

  // Find and remove quote blocks
  for (const pattern of QUOTE_PATTERNS) {
    const match = result.match(pattern);
    if (match) {
      result = result.substring(0, match.index).trim();
    }
  }

  // Remove lines starting with > (quoted text)
  const lines = result.split('\n');
  const filteredLines = [];
  let inQuoteBlock = false;

  for (const line of lines) {
    // Check if line is quoted
    if (line.trim().startsWith('>')) {
      inQuoteBlock = true;
      continue;
    }

    // If we were in a quote block and hit a non-quoted line, we're out
    if (inQuoteBlock && line.trim() && !line.trim().startsWith('>')) {
      // Check if this looks like continuation of quote context
      if (line.trim().match(/^(On|From|Sent|To|Subject|Date):/i)) {
        continue;
      }
      inQuoteBlock = false;
    }

    if (!inQuoteBlock) {
      filteredLines.push(line);
    }
  }

  return filteredLines.join('\n').trim();
}

/**
 * Get clean message body for chat display
 * Strips signatures and quoted content
 */
export function getCleanMessageBody(email) {
  let body = email.text || email.textBody || '';

  // If we only have HTML, try to extract text
  if (!body && email.html) {
    body = htmlToPlainText(email.html);
  }

  body = stripQuotedContent(body);
  body = stripSignature(body);

  return body.trim();
}

/**
 * Simple HTML to plain text conversion
 */
export function htmlToPlainText(html) {
  if (!html) return '';

  return html
    // Remove script and style tags with content
    .replace(/<script[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, '')
    // Convert common elements to text equivalents
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<li>/gi, '- ')
    // Remove remaining HTML tags
    .replace(/<[^>]+>/g, '')
    // Decode common HTML entities
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&') // last, or "&amp;lt;" is decoded twice
    // Clean up whitespace
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Generate a consistent color from an email address
 */
export function getAvatarColor(email) {
  const colors = [
    '#6366f1', // indigo
    '#10b981', // emerald
    '#f59e0b', // amber
    '#ef4444', // red
    '#3b82f6', // blue
    '#8b5cf6', // violet
    '#ec4899', // pink
    '#14b8a6', // teal
    '#f97316', // orange
    '#06b6d4', // cyan
  ];

  if (!email) return colors[0];

  let hash = 0;
  for (let i = 0; i < email.length; i++) {
    hash = email.charCodeAt(i) + ((hash << 5) - hash);
  }

  return colors[Math.abs(hash) % colors.length];
}

/**
 * Get initials from name or email
 */
export function getInitials(name, email) {
  if (name && !name.includes('@')) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) {
      return firstLetter(parts[0]) + firstLetter(parts[parts.length - 1]);
    }
    return firstLetter(name);
  }

  if (email) {
    return firstLetter(email);
  }

  return '?';
}

/**
 * Format relative time for chat display
 */
export function formatRelativeTime(dateStr) {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now - date;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < -5) return formatDateOnly(date);
  if (diffMins < 1) return tr('util.emailParser.justNow');
  if (diffMins < 60) return tr('util.emailParser.mAgo', { diffMins });
  if (diffHours < 24) return tr('util.emailParser.hAgo', { diffHours });
  if (diffDays === 1) return tr('bulk.ops.yesterday');
  if (diffDays < 7) return formatWeekdayShort(date);

  return formatDateOnly(date);
}

/**
 * Format time for message bubble — respects the user's time format setting.
 */
export function formatMessageTime(dateStr) {
  return formatTime(dateStr);
}

/**
 * Format date separator for chat view
 */
export function formatDateSeparator(dateStr) {
  const date = new Date(dateStr);
  const now = new Date();
  const diffDays = Math.floor((now - date) / 86400000);

  if (diffDays === 0) return tr('bulk.ops.today');
  if (diffDays === 1) return tr('bulk.ops.yesterday');

  return formatDateLong(date);
}

/**
 * Check if two dates are on different days
 */
export function isDifferentDay(date1Str, date2Str) {
  const date1 = new Date(date1Str);
  const date2 = new Date(date2Str);

  return date1.toDateString() !== date2.toDateString();
}

/**
 * Check if an email is from the user
 */
export function isFromUser(email, userEmail) {
  const fromAddress = email.from?.address?.toLowerCase() || '';
  if (!fromAddress) return false;
  return isOwnAddress(fromAddress, identitySet(userEmail));
}

/**
 * Read state lives in the IMAP flags array. A message carrying no flags at all
 * — a local-only Maildir restore, a header that landed before its flags did —
 * has never been marked seen either, so absence reads as unread.
 */
export function isUnread(email) {
  return !email?.flags?.includes('\\Seen');
}

/**
 * The unread-only list filter.
 *
 * `keepUid` is the message the user currently has open: opening an unread
 * message marks it read, and dropping it the instant that lands would pull the
 * row out from under the reader mid-sentence. It stays until the selection
 * moves on.
 *
 * Returns the input array itself when the filter is off — callers memoize on
 * identity, and a fresh array there would rebuild every row for nothing.
 */
/**
 * `keepId` is the open message, kept on screen even once it is read — compared
 * through `keyOf`, because in a list spanning mailboxes a uid names two rows.
 *
 * `keep` is every message read EARLIER in this filter session (the store's
 * `unreadKeep`). Keeping only the open one was not enough: move to the next
 * message and the one just read vanished, so the list lost a message the user
 * had been looking at a second ago. The set is emptied when the filter is
 * toggled, which is the only moment the user asks for the list to be re-cut.
 */
export function filterUnread(emails, unreadOnly, keepId, keyOf = (e) => e.uid, keep = null) {
  if (!unreadOnly) return emails || [];
  if (!emails) return [];
  const sticky = keep?.size ? keep : null;
  if (keepId == null && !sticky) return emails.filter(isUnread);
  return emails.filter(e => {
    if (isUnread(e)) return true;
    const key = keyOf(e);
    return (keepId != null && key === keepId) || !!sticky?.has(key);
  });
}
