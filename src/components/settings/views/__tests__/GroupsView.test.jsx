// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { GroupsView } from '../GroupsView';
import { AVATAR_COLORS } from '../../../../utils/accountAvatar';

afterEach(cleanup);

const accounts = [
  { id: 'a', email: 'alice@example.test', name: 'Alice', initial: 'A', color: '#8b5cf6', unread: 3 },
  { id: 'b', email: 'bob@example.test', name: 'Bob', initial: 'B', color: '#14b8a6', unread: 0 },
];
const study = { name: 'Study', count: 0, unread: 0, members: [], color: '#84cc16', customColor: false, icon: null };
const job = { name: 'Job', count: 1, unread: 3, members: ['a'], color: '#8b5cf6', customColor: true, icon: '💼' };

function setup(groups = [study], over = {}) {
  const props = {
    groups, accounts, colors: AVATAR_COLORS,
    onRename: vi.fn(() => 'ok'), onCreate: vi.fn(() => 'ok'), onDelete: vi.fn(),
    onIcon: vi.fn(), onColor: vi.fn(), onResetColor: vi.fn(), onToggleMember: vi.fn(), ...over,
  };
  render(<GroupsView {...props} />);
  return props;
}
const nameField = name => screen.getByRole('textbox', { name: `Group name: ${name}` });

describe('GroupsView', () => {
  it('lists empty registered group', () => {
    setup();
    expect(nameField('Study').value).toBe('Study');
    expect(screen.getByText('0 accounts · 0 unread')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Alice' }).getAttribute('aria-pressed')).toBe('false');
  });
  it('says so when there is no group', () => {
    setup([]);
    expect(screen.getByText(/No groups yet/)).toBeTruthy();
  });
  it('summarises members and unread', () => {
    setup([job]);
    expect(screen.getByText('1 account · 3 unread')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Alice' }).getAttribute('aria-pressed')).toBe('true');
  });
  it('rename commits', () => {
    const props = setup();
    fireEvent.change(nameField('Study'), { target: { value: 'School' } });
    fireEvent.keyDown(nameField('Study'), { key: 'Enter' });
    expect(props.onRename).toHaveBeenCalledWith('Study', 'School');
  });
  it('rename commits on blur and ignores an unchanged name', () => {
    const props = setup();
    fireEvent.blur(nameField('Study'));
    expect(props.onRename).not.toHaveBeenCalled();
    fireEvent.change(nameField('Study'), { target: { value: 'School' } });
    fireEvent.blur(nameField('Study'));
    expect(props.onRename).toHaveBeenCalledWith('Study', 'School');
  });
  it('rename collision shows error', () => {
    setup([study, job], { onRename: vi.fn(() => 'exists') });
    fireEvent.change(nameField('Study'), { target: { value: 'job' } });
    fireEvent.keyDown(nameField('Study'), { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('A group with this name exists');
    expect(nameField('Study').value).toBe('job');
  });
  it('Escape puts the old name back', () => {
    const props = setup();
    fireEvent.change(nameField('Study'), { target: { value: 'School' } });
    fireEvent.keyDown(nameField('Study'), { key: 'Escape' });
    expect(nameField('Study').value).toBe('Study');
    expect(props.onRename).not.toHaveBeenCalled();
  });
  it('limits a name to 40 characters', () => {
    setup();
    expect(nameField('Study').getAttribute('maxlength')).toBe('40');
  });

  it('pick emoji sets icon', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    fireEvent.click(screen.getByRole('button', { name: '🏡' }));
    expect(props.onIcon).toHaveBeenCalledWith('Study', '🏡');
    expect(screen.queryByPlaceholderText('Type or paste any emoji')).toBeNull();
  });
  it('typed emoji sets icon', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    fireEvent.change(screen.getByPlaceholderText('Type or paste any emoji'), { target: { value: '🎓' } });
    expect(props.onIcon).toHaveBeenCalledWith('Study', '🎓');
  });
  it.each([['flag', '🇱🇹'], ['keycap', '1️⃣'], ['family', '👨‍👩‍👧']])('a pasted %s is an emoji', (_, emoji) => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    fireEvent.change(screen.getByPlaceholderText('Type or paste any emoji'), { target: { value: emoji } });
    expect(props.onIcon).toHaveBeenCalledWith('Study', emoji);
  });
  it('typed non-emoji rejected', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    fireEvent.change(screen.getByPlaceholderText('Type or paste any emoji'), { target: { value: 'a' } });
    expect(props.onIcon).not.toHaveBeenCalled();
    expect(screen.getByText('That is not an emoji')).toBeTruthy();
  });
  it('keeps the first emoji of a longer paste', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    fireEvent.change(screen.getByPlaceholderText('Type or paste any emoji'), { target: { value: '🏠🏡' } });
    expect(props.onIcon).toHaveBeenCalledWith('Study', '🏠');
  });
  it('No icon clears the icon', () => {
    const props = setup([job]);
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Job' }));
    fireEvent.click(screen.getByRole('button', { name: 'No icon' }));
    expect(props.onIcon).toHaveBeenCalledWith('Job', null);
  });
  it('picker has close button', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    const close = screen.getByRole('button', { name: 'Close picker' });
    expect(close.textContent).toContain('✕');
    fireEvent.click(close);
    expect(screen.queryByPlaceholderText('Type or paste any emoji')).toBeNull();
    expect(props.onIcon).not.toHaveBeenCalled();
  });
  it('Escape closes the picker', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    fireEvent.keyDown(screen.getByPlaceholderText('Type or paste any emoji'), { key: 'Escape' });
    expect(screen.queryByPlaceholderText('Type or paste any emoji')).toBeNull();
  });
  it('offers no System picker', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Change icon: Study' }));
    expect(screen.queryByRole('button', { name: 'System picker' })).toBeNull();
  });
  it('shows the emoji on the icon button', () => {
    setup([job]);
    expect(screen.getByRole('button', { name: 'Change icon: Job' }).textContent).toBe('💼');
  });

  it('preset swatch sets color', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: `Group color: ${AVATAR_COLORS[2]}` }));
    expect(props.onColor).toHaveBeenCalledWith('Study', AVATAR_COLORS[2]);
  });
  it('hex paste sets color', () => {
    const props = setup();
    fireEvent.change(screen.getByRole('textbox', { name: 'Hex color: Study' }), { target: { value: '#E07A5F' } });
    expect(props.onColor).toHaveBeenCalledWith('Study', '#e07a5f');
  });
  it('hex without a hash is accepted, a bad code is not', () => {
    const props = setup();
    const hex = screen.getByRole('textbox', { name: 'Hex color: Study' });
    fireEvent.change(hex, { target: { value: 'e07a5f' } });
    expect(props.onColor).toHaveBeenCalledWith('Study', '#e07a5f');
    props.onColor.mockClear();
    fireEvent.change(hex, { target: { value: '#zzzzzz' } });
    fireEvent.blur(hex);
    expect(props.onColor).not.toHaveBeenCalled();
  });
  it('color well sets color', () => {
    const props = setup();
    fireEvent.change(screen.getByLabelText('Pick any color: Study'), { target: { value: '#112233' } });
    expect(props.onColor).toHaveBeenCalledWith('Study', '#112233');
  });
  it('Reset shows for a picked colour only', () => {
    const props = setup([study, job]);
    expect(screen.getAllByRole('button', { name: 'Reset' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(props.onResetColor).toHaveBeenCalledWith('Job');
  });

  it('member toggle assigns account', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Alice' }));
    expect(props.onToggleMember).toHaveBeenCalledWith('Study', 'a', true);
  });
  it('member toggle removes a member', () => {
    const props = setup([job]);
    fireEvent.click(screen.getByRole('button', { name: 'Alice' }));
    expect(props.onToggleMember).toHaveBeenCalledWith('Job', 'a', false);
  });
  it('delete unassigns', () => {
    const props = setup([job]);
    fireEvent.click(screen.getByRole('button', { name: 'Delete group Job' }));
    expect(props.onDelete).toHaveBeenCalledWith('Job');
  });

  it('+ New group adds a draft row, committed by Enter', () => {
    const props = setup([]);
    fireEvent.click(screen.getByRole('button', { name: /New group/ }));
    const draft = screen.getByRole('textbox', { name: 'Group name' });
    fireEvent.change(draft, { target: { value: 'Team' } });
    fireEvent.keyDown(draft, { key: 'Enter' });
    expect(props.onCreate).toHaveBeenCalledWith('Team');
    expect(screen.queryByRole('textbox', { name: 'Group name' })).toBeNull();
  });
  it('an empty draft vanishes on blur and creates nothing', () => {
    const props = setup([]);
    fireEvent.click(screen.getByRole('button', { name: /New group/ }));
    fireEvent.blur(screen.getByRole('textbox', { name: 'Group name' }));
    expect(props.onCreate).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Group name' })).toBeNull();
  });
  it('a refused draft name keeps the draft and shows the error', () => {
    setup([study], { onCreate: vi.fn(() => 'exists') });
    fireEvent.click(screen.getByRole('button', { name: /New group/ }));
    const draft = screen.getByRole('textbox', { name: 'Group name' });
    fireEvent.change(draft, { target: { value: 'study' } });
    fireEvent.keyDown(draft, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('A group with this name exists');
    expect(screen.getByRole('textbox', { name: 'Group name' })).toBeTruthy();
  });
  it('a draft past the group limit says so and stays', () => {
    setup([study], { onCreate: vi.fn(() => 'limit') });
    fireEvent.click(screen.getByRole('button', { name: /New group/ }));
    const draft = screen.getByRole('textbox', { name: 'Group name' });
    fireEvent.change(draft, { target: { value: 'Team' } });
    fireEvent.keyDown(draft, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('You can have up to 100 groups');
    expect(screen.getByRole('textbox', { name: 'Group name' })).toBeTruthy();
  });
  it('rows keep their own scope', () => {
    setup([study, job]);
    const row = screen.getByRole('group', { name: 'Job' });
    expect(within(row).getByRole('button', { name: 'Alice' }).getAttribute('aria-pressed')).toBe('true');
  });
});
