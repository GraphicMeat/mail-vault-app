// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SenderPicker } from '../SenderPicker';
import { selectableRows } from '../../../components/ui/emailSelectorModel';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubLayout() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (s) => s });
}

const option = (id, name, group) => ({ value: `${id} ${id}@x.test`, name, address: `${id}@x.test`, group });

it('heads each account group in the From list, ungrouped accounts first and unheaded', async () => {
  stubLayout();
  const options = [option('a3', 'Bart', null), option('a1', 'Ada', 'Work'), option('g1', 'Grace', 'Home')];
  render(<SenderPicker ariaLabel="From" options={options} value={options[1].value} onChange={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /From/ }));
  const list = await screen.findByRole('listbox');
  const work = within(list).getByRole('group', { name: 'Work' });
  expect(within(work).getByRole('option', { name: /Ada/ })).toBeTruthy();
  const home = within(list).getByRole('group', { name: 'Home' });
  expect(within(home).getByRole('option', { name: /Grace/ })).toBeTruthy();
  expect(within(list).getByText('Work')).toBeTruthy();
  const bart = within(list).getByRole('option', { name: /Bart/ });
  expect(work.contains(bart) || home.contains(bart)).toBe(false);
});

it('keeps the From list flat when no account is in a group', async () => {
  stubLayout();
  const options = [option('a1', 'Ada', null), option('g1', 'Grace', null)];
  render(<SenderPicker ariaLabel="From" options={options} value={options[0].value} onChange={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /From/ }));
  const list = await screen.findByRole('listbox');
  expect(within(list).queryByRole('group')).toBeNull();
  expect(within(list).getAllByRole('option')).toHaveLength(2);
});

it('names the group of every row, aliases included', () => {
  const item = (id) => ({ value: id, address: `${id}@x.test`, name: '', aliases: [] });
  const work = { ...item('a1'), aliases: [{ value: 'a1 alias@x.test', address: 'alias@x.test', name: '' }] };
  const rows = selectableRows([], [{ name: null, items: [item('a3')] }, { name: 'Work', items: [work] }]);
  expect(rows.map((r) => [r.value, r.section])).toEqual([['a3', null], ['a1', 'Work'], ['a1 alias@x.test', 'Work']]);
});
