// A saved view grouped by recipient: one list, with a heading per address its mail was sent to.
import { compareNames } from './collation.js';
import { threadRowMembers } from './emailParser.js';

/** `ViewDef.group` values that group by recipient: addresses A to Z, or newest mail first. */
export const RECIPIENT_GROUPINGS = ['recipient', 'recipient:recent'];
export const groupsByRecipient = grouping => RECIPIENT_GROUPINGS.includes(grouping);

/** What a view's recipient text asks for, lowercase: twin of `recipient_texts` in src-core's search_index/query.rs. */
function recipientTexts(filter) {
  const text = (filter || '').trim().toLowerCase();
  const parts = text.split(/[,;]/).map(part => part.trim()).filter(Boolean);
  return parts.every(part => /[@.]/.test(part)) ? parts : [text];
}

/**
 * The address a message was sent to, lowercase: the first in To, Cc or Bcc that has the view's
 * `to` text (any one of several) in its name or address (as the index matches it), or the first To without one.
 * '' when there is none.
 */
export function recipientOf(email, filter) {
  const wanted = recipientTexts(filter);
  const people = (wanted.length ? [email.to, email.cc, email.bcc] : [email.to]).flat().filter(person => person?.address);
  const found = wanted.length ? people.find(({ name, address }) => {
    const person = `${name || ''} <${address}>`.toLowerCase();
    return wanted.some(text => person.includes(text));
  }) : people[0];
  return found ? found.address.trim().toLowerCase() : '';
}

const localPart = address => address.slice(0, address.lastIndexOf('@'));

/**
 * List rows (newest first) reordered so each address's stay together, still newest first, and
 * `heads`: the index each group starts at, to the group. Mail with no matching address goes last.
 */
export function groupByRecipient(rows, { filter, recent = false } = {}) {
  const groups = new Map();
  let group;
  for (const row of rows) {
    // An unfolded thread's messages stay under their thread.
    if (row.type !== 'thread-member' || !group) {
      const emails = row.thread ? threadRowMembers(row.thread.emails) : [row.email];
      const address = emails.map(email => recipientOf(email, filter)).find(Boolean) || '';
      if (!groups.has(address)) groups.set(address, { address, rows: [] });
      group = groups.get(address);
    }
    group.rows.push(row);
  }
  // The rows come newest first, so the groups already stand in order of their newest mail.
  const ordered = [...groups.values()].sort((a, b) => (!a.address - !b.address)
    || (recent ? 0 : compareNames(localPart(a.address), localPart(b.address)) || compareNames(a.address, b.address)));
  const heads = new Map();
  let at = 0;
  for (const each of ordered) {
    heads.set(at, each);
    at += each.rows.length;
  }
  return { rows: ordered.flatMap(each => each.rows), heads };
}
