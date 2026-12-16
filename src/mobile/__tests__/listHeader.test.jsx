// @vitest-environment jsdom
// The list header (ListHeader.jsx): the line under the title is the header's own row, so it can
// run under the tools (Select, Search) instead of stopping at the title's column.
import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup } from '@testing-library/react';
import ListHeader from '../ListHeader.jsx';

afterEach(cleanup);

describe('ListHeader', () => {
  it('draws the sub-line as a row of the header, after the tools', () => {
    render(<ListHeader title="Inbox" sub={<span data-sub>Checking 3 accounts</span>} onMenu={() => {}} onSelect={() => {}} onSearch={() => {}} />);
    const header = document.querySelector('header.mv-header');
    const sub = document.querySelector('.mv-header__sub');
    expect(sub.parentElement).toBe(header);
    expect(header.lastElementChild).toBe(sub);
    expect(sub.querySelector('[data-sub]').textContent).toBe('Checking 3 accounts');
  });
});
