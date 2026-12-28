/// A view's search words as OR-groups of AND-words, saved in the notation the
/// daemon reads (`search_index::query::boolean_groups`):
/// `jasinskio && 14a-37 || mindaugo 30`. Every word in a group must appear;
/// any one group is enough. The editor always holds at least one group.
/// ponytail: one level only, an OR of ANDs. `a && (b || c)` is written out as
/// `a && b || a && c`; parse a tree if that ever gets common.

const OPERATOR = /&&|\|\|/;
const clean = word => word.replace(/[()]/g, ' ').trim().replace(/\s+/g, ' ');
const words = text => [...new Set(text.split(/&&|,/).map(clean).filter(Boolean))];
const tidy = groups => {
  const kept = groups.filter(group => group.length);
  return kept.length ? kept : [[]];
};

export function parseGroups(query) {
  const text = (query || '').trim();
  // Saved before groups existed: no operator, and the spaces were the ANDs.
  if (!OPERATOR.test(text)) return [[...new Set(text.split(/\s+/).filter(Boolean))]];
  return tidy(text.split('||').map(words));
}

/// A sender filter in the same notation. Saved before groups existed it is one
/// name, spaces and commas and all — "Smith, John" never meant Smith AND John,
/// and the daemon still reads it whole.
export function parseSenders(text) {
  if (OPERATOR.test(text || '')) return parseGroups(text);
  const name = (text || '').trim();
  return [name ? [name] : []];
}

/// The names a sender filter looks for, any of them: `tom || Smith, John`.
export const splitSenders = text => (text || '').split('||').map(name => name.trim()).filter(Boolean);
export const joinSenders = names => names.join(' || ');

/// Whether `sender` (its name and address) passes the filter `text`, as the
/// index reads it: one of the names, and every part of a name joined by `&&`.
export function senderMatches(text, sender) {
  const names = splitSenders(text);
  const held = String(sender ?? '').toLocaleLowerCase();
  return !names.length || names.some(name => name.split('&&').every(part => held.includes(part.trim().toLocaleLowerCase())));
}

export const serializeGroups = groups => groups.filter(group => group.length)
  .map(group => group.join(' && ')).join(' || ');

/// The query words, saved. One phrase and nothing else carries no operator,
/// and operator-free text is read the pre-groups way, spaces as ANDs, both
/// here and by the daemon: "quarterly report" would come back as two words.
/// A trailing `||` marks it as groups; the empty group after it is dropped.
export function serializeQuery(groups) {
  const text = serializeGroups(groups);
  return !OPERATOR.test(text) && /\s/.test(text) ? `${text} ||` : text;
}

/// Words added to a saved query, each as a group of its own: one more way in,
/// never a narrowing of what the view already finds. A word already standing
/// alone as a group is not added twice (case aside); one that is only part of
/// an AND group still is, since alone it finds more.
export function appendTerms(query, terms) {
  const groups = parseGroups(query).filter(group => group.length);
  const known = new Set(groups.filter(group => group.length === 1).map(([word]) => word.toLowerCase()));
  const added = [];
  for (const term of terms || []) {
    const word = clean(String(term ?? ''));
    if (!word || known.has(word.toLowerCase())) continue;
    known.add(word.toLowerCase());
    added.push([word]);
  }
  return serializeQuery([...groups, ...added]);
}

/// Typed text joins the last group; each `||` in it starts a new one, so
/// `a && b || c` typed into an empty editor is two groups.
export function addTyped(groups, text) {
  const [first, ...rest] = text.split('||').map(words);
  const next = groups.map(group => [...group]);
  const last = next[next.length - 1];
  for (const word of first) if (!last.includes(word)) last.push(word);
  return [...next, ...rest];
}

/// The OR adds an empty group to type into, never a second one.
export const addGroup = groups => groups[groups.length - 1]?.length === 0 ? groups : [...groups, []];

export function removeGroup(groups, g) {
  return tidy(groups.filter((_, index) => index !== g));
}

export function removeWord(groups, g, i) {
  const next = groups.map(group => [...group]);
  next[g].splice(i, 1);
  return next.length > 1 && !next[g].length ? tidy(next) : next;
}

/// Backspace in an empty input: the last word goes, else the empty box an OR left.
export function removeLast(groups) {
  const g = groups.length - 1;
  if (groups[g].length) return removeWord(groups, g, groups[g].length - 1);
  return removeGroup(groups, g);
}

/// A drag ends: `item` is `{ kind: 'word', g, i }` or `{ kind: 'or' }`;
/// `target` is a word (`{ g, i }`), a group (`{ g }`) or `{ g: 'new' }`.
/// The OR dropped on a word splits its group there; a word dropped on the OR
/// becomes a group of its own.
export function dropItem(groups, item, target) {
  const next = groups.map(group => [...group]);
  if (item.kind === 'or') {
    if (target.g === 'new' || !(target.i > 0)) return addGroup(next);
    next.splice(target.g, 1, next[target.g].slice(0, target.i), next[target.g].slice(target.i));
    return next;
  }
  const word = next[item.g][item.i];
  if (target.g === item.g && (target.i === undefined || target.i === item.i)) return groups;
  next[item.g][item.i] = null;
  if (target.g === 'new') next.push([word]);
  else if (!next[target.g].includes(word)) next[target.g].splice(target.i ?? next[target.g].length, 0, word);
  return tidy(next.map(group => group.filter(entry => entry !== null)));
}
