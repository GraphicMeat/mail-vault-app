import { describe, expect, it } from 'vitest';
import { addGroup, addTyped, appendTerms, dropItem, parseGroups, parseSenders, removeGroup, removeWord, serializeGroups, senderMatches, serializeQuery, splitSenders } from '../queryGroups';

describe('view query groups', () => {
  it('reads the notation back as OR groups of AND words', () => {
    expect(parseGroups('(jasinskio && 14a-37) || (mindaugo 30)')).toEqual([['jasinskio', '14a-37'], ['mindaugo 30']]);
    expect(parseGroups('')).toEqual([[]]);
    expect(parseGroups('|| &&')).toEqual([[]]);
  });

  it('reads a query saved before groups as its space-separated words', () => {
    expect(parseGroups('service  jasinskio service')).toEqual([['service', 'jasinskio']]);
  });

  it('writes the notation the daemon reads, dropping empty groups', () => {
    expect(serializeGroups([['jasinskio', '14a-37'], [], ['mindaugo 30']])).toBe('jasinskio && 14a-37 || mindaugo 30');
    expect(serializeGroups([['invoice']])).toBe('invoice');
    expect(serializeGroups([[]])).toBe('');
  });

  it('adds typed words to the last group and opens a group per ||', () => {
    expect(addTyped([['a']], 'b, c && a || d')).toEqual([['a', 'b', 'c'], ['d']]);
    expect(addTyped([['a']], 'b ||')).toEqual([['a', 'b'], []]);
  });

  it('removing a group\'s last word removes the group, never the only one', () => {
    expect(removeWord([['a'], ['b']], 0, 0)).toEqual([['b']]);
    expect(removeWord([['a']], 0, 0)).toEqual([[]]);
  });

  it('moves a dropped word to a group, before a word, or into a new group', () => {
    const groups = [['a', 'b'], ['c']];
    expect(dropItem(groups, { kind: 'word', g: 0, i: 1 }, { g: 1 })).toEqual([['a'], ['c', 'b']]);
    expect(dropItem(groups, { kind: 'word', g: 1, i: 0 }, { g: 0, i: 0 })).toEqual([['c', 'a', 'b']]);
    expect(dropItem(groups, { kind: 'word', g: 0, i: 0 }, { g: 'new' })).toEqual([['b'], ['c'], ['a']]);
    expect(dropItem(groups, { kind: 'word', g: 0, i: 1 }, { g: 0, i: 0 })).toEqual([['b', 'a'], ['c']]);
    expect(dropItem(groups, { kind: 'word', g: 0, i: 0 }, { g: 0 })).toBe(groups);
    expect(dropItem([['a'], ['a', 'b']], { kind: 'word', g: 0, i: 0 }, { g: 1 })).toEqual([['a', 'b']]);
  });

  it('the OR dropped on a word splits its group there, anywhere else adds a group', () => {
    expect(dropItem([['a', 'b', 'c']], { kind: 'or' }, { g: 0, i: 1 })).toEqual([['a'], ['b', 'c']]);
    expect(dropItem([['a', 'b']], { kind: 'or' }, { g: 0, i: 0 })).toEqual([['a', 'b'], []]);
    expect(dropItem([['a']], { kind: 'or' }, { g: 0 })).toEqual([['a'], []]);
  });

  it('the OR adds one empty group to type into, never a second', () => {
    expect(addGroup([['a']])).toEqual([['a'], []]);
    const open = [['a'], []];
    expect(addGroup(open)).toBe(open);
    expect(dropItem(open, { kind: 'or' }, { g: 'new' })).toEqual([['a'], []]);
  });

  it('removes an empty group, never the only one', () => {
    expect(removeGroup([['a'], []], 1)).toEqual([['a']]);
    expect(removeGroup([[], ['b']], 0)).toEqual([['b']]);
    expect(removeGroup([[]], 0)).toEqual([[]]);
  });

  it('a sender without an operator is one name, spaces and all', () => {
    expect(parseSenders('Ann Lee')).toEqual([['Ann Lee']]);
    expect(parseSenders(' Smith, John ')).toEqual([['Smith, John']]);
    expect(serializeGroups(parseSenders('Smith, John'))).toBe('Smith, John');
    expect(parseSenders('')).toEqual([[]]);
    expect(parseSenders(null)).toEqual([[]]);
    expect(parseSenders('acme && billing || Ann Lee')).toEqual([['acme', 'billing'], ['Ann Lee']]);
  });
});

describe('serializeQuery', () => {
  it('keeps a lone phrase a phrase when it is read back', () => {
    const saved = serializeQuery([['quarterly report']]);
    expect(saved).toBe('quarterly report ||');
    expect(parseGroups(saved)).toEqual([['quarterly report']]);
  });

  it('leaves everything else as serializeGroups writes it', () => {
    expect(serializeQuery([['invoice']])).toBe('invoice');
    expect(serializeQuery([['a b', 'c']])).toBe('a b && c');
    expect(serializeQuery([['a'], ['b c']])).toBe('a || b c');
    expect(serializeQuery([[]])).toBe('');
  });
});

/// The reader pane's builder adds an email's words to a view: each word is one
/// more way in (an OR), never a narrowing of what the view already finds.
describe('appendTerms', () => {
  it('adds each word as a group of its own', () => {
    expect(appendTerms('quarterly report', ['invoice'])).toBe('quarterly && report || invoice');
    expect(appendTerms('', ['invoice'])).toBe('invoice');
    expect(appendTerms('', ['invoice', 'acme'])).toBe('invoice || acme');
  });

  it('skips a word the view already has on its own, case aside', () => {
    expect(appendTerms('a || b', ['b'])).toBe('a || b');
    expect(appendTerms('Invoice || acme', ['invoice'])).toBe('Invoice || acme');
    expect(appendTerms('', ['invoice', 'Invoice', ' invoice '])).toBe('invoice');
  });

  it('still adds a word that is only part of an AND group', () => {
    expect(appendTerms('invoice && acme', ['invoice'])).toBe('invoice && acme || invoice');
  });

  it('drops blank words', () => {
    expect(appendTerms('a', ['', '  ', null, 'b'])).toBe('a || b');
    expect(appendTerms('a', [])).toBe('a');
    expect(appendTerms('', [])).toBe('');
  });

  it('keeps a phrase a phrase when it is read back', () => {
    expect(parseGroups(appendTerms('quarterly report', ['net 30']))).toEqual([['quarterly', 'report'], ['net 30']]);
    expect(appendTerms('', ['net 30'])).toBe('net 30 ||');
    expect(parseGroups(appendTerms('', ['net 30']))).toEqual([['net 30']]);
  });
});

describe('a sender filter of several names', () => {
  it('splits on || only', () => {
    expect(splitSenders('tom || Smith, John || ')).toEqual(['tom', 'Smith, John']);
    expect(splitSenders(null)).toEqual([]);
  });
  it('matches any of its names, and every part of one joined by &&', () => {
    expect(senderMatches('tom || ANN', 'Ann Lee ann@acme.test')).toBe(true);
    expect(senderMatches('tom || bob', 'Ann Lee ann@acme.test')).toBe(false);
    expect(senderMatches('ann && acme', 'Ann Lee ann@acme.test')).toBe(true);
    expect(senderMatches('ann && bob', 'Ann Lee ann@acme.test')).toBe(false);
    expect(senderMatches('', 'anyone')).toBe(true);
  });
});
