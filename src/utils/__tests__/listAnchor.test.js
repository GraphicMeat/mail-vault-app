import { describe, expect, it } from 'vitest';
import { anchorShift } from '../listAnchor';

/** A list as the virtualizer places it: [id, height] from the top down. */
const list = (...rows) => {
  let end = 0;
  return { ids: rows.map(([id]) => id), ends: rows.map(([, height]) => (end += height)) };
};
const place = ({ ids, ends }) => ({ items: ends.map((end) => ({ end })), rowId: (i) => ids[i] });
const shift = (was, now, top) => anchorShift(place(was), place(now), top);
const plain = (...ids) => list(...ids.map((id) => [id, 50]));

describe('how far the row being read moved', () => {
  const was = plain('a', 'b', 'c', 'd', 'e');

  it('is the height of what came above it', () => {
    expect(shift(was, plain('new', 'a', 'b', 'c', 'd', 'e'), 120)).toBe(50);
  });

  it('goes by the heights, not by the number of rows', () => {
    expect(shift(was, list(['new', 90], ['a', 50], ['b', 73], ['c', 50], ['d', 50], ['e', 50]), 120)).toBe(113);
  });

  it('is measured at the row itself, under a header that moved onto or off its slot', () => {
    // A month header (26) sits above the row in the row's own slot.
    expect(shift(list(['a', 50], ['b', 50], ['c', 76]), list(['a', 50], ['b', 50], ['new', 76], ['c', 50]), 110)).toBe(50);
  });

  it('is negative when rows above it went', () => {
    expect(shift(was, plain('b', 'c', 'd', 'e'), 120)).toBe(-50);
  });

  it('goes by the nearest row still there when the first one went, the one under it first', () => {
    expect(shift(was, plain('new', 'a', 'b', 'd', 'e'), 120)).toBe(0);
    expect(shift(was, plain('new', 'a', 'b'), 120)).toBe(50);
  });

  it('is nothing when rows came under it, or none of the rows is there any more', () => {
    expect(shift(was, plain('a', 'b', 'c', 'x', 'd', 'e'), 120)).toBe(0);
    expect(shift(was, plain('x', 'y', 'z'), 120)).toBe(0);
    expect(shift(was, plain(), 120)).toBe(0);
    expect(shift(plain(), was, 120)).toBe(0);
  });

  it('goes by the last row when the list ends above the place scrolled to', () => {
    expect(shift(was, plain('new', 'a', 'b', 'c', 'd', 'e'), 9000)).toBe(50);
  });

  it('asks for no row but the first one when nothing above it changed', () => {
    const asked = [];
    const now = { items: was.ends.map((end) => ({ end })), rowId: (i) => { asked.push(i); return was.ids[i]; } };
    expect(anchorShift(place(was), now, 120)).toBe(0);
    expect(asked).toEqual([2]);
  });
});
