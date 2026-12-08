// The phone's two layouts (layout.js): one column on a phone, and on a wide screen (the open
// iPhone Duo, an iPad) the list in the left third with the open message in the right two thirds,
// as Mail does. The reader's bar fills the room it has: the chosen actions first, then the
// replies and the rest, so a wide reader needs More only for what is left.
import { describe, it, expect } from 'vitest';
import { SPLIT_QUERY, readerRoom, widenBar } from '../layout.js';

describe('split layout query', () => {
  it('splits wide, tall screens only (not a phone on its side)', () => {
    expect(SPLIT_QUERY).toContain('min-width: 700px');
    expect(SPLIT_QUERY).toContain('min-height: 500px');
  });
});

describe('reader bar room', () => {
  it('has no room beyond the chosen actions on a 375pt phone', () => {
    expect(readerRoom(375)).toBe(0);
  });
  it('gives the closed Duo (466pt) one more', () => {
    expect(readerRoom(466)).toBe(1);
  });
  it('fits every action in the open Duo reader (two thirds of 951pt)', () => {
    expect(readerRoom(634)).toBeGreaterThanOrEqual(4);
  });
});

describe('widenBar', () => {
  const bar = ['toggleRead', 'flag', 'move', 'delete'];
  const more = ['spam', 'reply', 'replyAll', 'forward'];

  it('changes nothing without room', () => {
    expect(widenBar(bar, more, 0)).toEqual({ bar, more });
  });

  it('keeps a bar the user cut short as it is on a phone', () => {
    expect(widenBar(['delete'], more, 0)).toEqual({ bar: ['delete'], more });
    expect(widenBar([], more, 0)).toEqual({ bar: [], more });
  });

  it('brings Reply in first, as Mail keeps it on the bar', () => {
    expect(widenBar(bar, more, 1)).toEqual({ bar: [...bar, 'reply'], more: ['spam', 'replyAll', 'forward'] });
  });

  it('brings every action in when there is room', () => {
    const wide = widenBar(bar, more, 5);
    expect(wide.bar).toEqual([...bar, 'reply', 'replyAll', 'forward', 'spam']);
    expect(wide.more).toEqual([]);
  });

  it('keeps the chosen bar order first', () => {
    expect(widenBar(['delete', 'reply'], ['toggleRead', 'flag', 'move', 'replyAll'], 2).bar).toEqual(['delete', 'reply', 'replyAll', 'toggleRead']);
  });
});
