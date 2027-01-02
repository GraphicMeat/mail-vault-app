// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { create } from 'zustand';

vi.mock('lucide-react', () => {
  const icon = (name) => props => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, { get: (_t, name) => typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name)), has: () => true });
});
vi.mock('../../i18n/index.js', () => ({ t: key => key, useT: () => (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) }));
// The sender field asks the daemon for suggestions; these tests type free text.
vi.mock('../../services/daemonClient', () => ({ daemonCall: async () => [] }));

let useViewStoreMock;
let useTagStoreMock;
let useFieldStoreMock;
let useMailStoreMock;
vi.mock('../../stores/viewStore', () => ({
  useViewStore: Object.assign(selector => useViewStoreMock(selector), { getState: () => useViewStoreMock.getState() }),
  viewLabel: (view, translate) => view.name || translate(`views.builtin.${view.builtin}`),
}));
vi.mock('../../stores/tagStore', () => ({
  useTagStore: Object.assign(selector => useTagStoreMock(selector), { getState: () => useTagStoreMock.getState() }),
}));
vi.mock('../../stores/fieldStore', () => ({
  useFieldStore: Object.assign(selector => useFieldStoreMock(selector), { getState: () => useFieldStoreMock.getState() }),
}));
vi.mock('../../stores/mailStore', () => ({
  useMailStore: Object.assign(selector => useMailStoreMock(selector), { getState: () => useMailStoreMock.getState() }),
}));

const { ViewEditor } = await import('../ViewEditor');

const MINE = {
  id: 'v1', name: 'Receipts', icon: 'tag', position: 1, builtin: null,
  def: { query: 'invoice', tags: ['t1'], fields: [], starred: null, unread: null, answered: null, hasAttachments: true },
};
const STARRED = { id: 'builtin-starred', name: '', icon: 'star', position: 0, builtin: 'starred', def: { starred: true } };

beforeEach(() => {
  useViewStoreMock = create(() => ({
    views: [STARRED, MINE],
    saveView: vi.fn(async view => view),
    deleteView: vi.fn(async () => {}),
    previewDef: vi.fn(async () => ({ available: true, reason: null, rows: [], total: 0 })),
  }));
  useTagStoreMock = create(() => ({ tags: [{ id: 't1', name: 'Receipts' }, { id: 't2', name: 'Clients' }] }));
  useFieldStoreMock = create(() => ({
    fields: { 'acct-1': [{ id: 'f1', name: 'Priority', kind: 'select', options: [{ id: 'hi', label: 'High' }] }] },
    fieldsFor(accountId) { return this.fields[accountId] || []; },
  }));
  useMailStoreMock = create(() => ({ activeAccountId: 'acct-1' }));
});
afterEach(cleanup);

describe('editing a saved view', () => {
  it('opens on what the view already says', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    expect(screen.getByTestId('view-name').value).toBe('Receipts');
    expect(screen.getByText('invoice')).toBeTruthy();
    expect(screen.getByTestId('view-attachments').getAttribute('aria-pressed')).toBe('true');
    // A chosen tag is a chip; the others are offered as the tag field is typed in.
    expect(screen.getByTestId('view-tag-t1')).toBeTruthy();
    expect(screen.queryByTestId('view-tag-t2')).toBeNull();
  });

  it('saves the name, the text and the filters together', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('view-name'), { target: { value: 'Unpaid' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.remove invoice' }));
    fireEvent.change(screen.getByTestId('view-query'), { target: { value: 'overdue' } });
    fireEvent.change(screen.getByTestId('view-tags'), { target: { value: 'cli' } });
    fireEvent.click(screen.getByTestId('view-tag-t2'));
    fireEvent.click(screen.getByTestId('view-starred-yes'));
    fireEvent.submit(screen.getByTestId('view-editor-form'));

    const [saved] = useViewStoreMock.getState().saveView.mock.calls[0];
    expect(saved.id).toBe('v1');
    expect(saved.name).toBe('Unpaid');
    expect(saved.def.query).toBe('overdue');
    expect(saved.def.tags.sort()).toEqual(['t1', 't2']);
    expect(saved.def.starred).toBe(true);
    expect(saved.def.hasAttachments).toBe(true);
  });

  it('adds separate AND search keys, displays them as removable chips, and saves them', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    const input = screen.getByTestId('view-query');
    fireEvent.change(input, { target: { value: 'service && jasinskio' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'common.remove service' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'common.remove jasinskio' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'common.remove invoice' }));
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.query).toBe('service && jasinskio');
  });

  it('keeps a typed phrase whole and starts an OR group at ||', () => {
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, query: '' } }} onClose={() => {}} />);
    const input = screen.getByTestId('view-query');
    fireEvent.change(input, { target: { value: 'jasinskio && 14a-37 || mindaugo 30' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('view-query-group-0').textContent).toContain('jasinskio');
    expect(screen.getByTestId('view-query-group-1').textContent).toContain('mindaugo 30');
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.query)
      .toBe('jasinskio && 14a-37 || mindaugo 30');
  });

  it('the OR button starts a group that the next word goes into', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('view-query-or'));
    expect(screen.getByTestId('view-query-group-1')).toBeTruthy();
    fireEvent.change(screen.getByTestId('view-query'), { target: { value: 'receipt' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.query).toBe('invoice || receipt');
  });

  /// jsdom has no layout, so the element under the pointer is stubbed.
  const dragTo = (from, element, { up = true } = {}) => {
    document.elementFromPoint = vi.fn(() => element);
    fireEvent.pointerDown(from, { button: 0, isPrimary: true, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(from, { clientX: 50, clientY: 40 });
    if (up) fireEvent.pointerUp(from, { clientX: 50, clientY: 40 });
    delete document.elementFromPoint;
  };

  it('dragging a word onto the OR button moves it to a group of its own, and does not remove it', () => {
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, query: 'a1 && b2 && c3' } }} onClose={() => {}} />);
    const word = () => screen.getByText('b2');
    // Dropped on nothing: the drag, and the click that ends it, leave it be.
    dragTo(word(), null);
    fireEvent.click(word());
    expect(word()).toBeTruthy();
    dragTo(word(), screen.getByTestId('view-query-or'));
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.query).toBe('a1 && c3 || b2');
  });

  it('dropping a word on a word in another box ANDs the two', () => {
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, query: 'jasinskio || 14a-37 || mindaugo' } }} onClose={() => {}} />);
    dragTo(screen.getByText('14a-37'), screen.getByText('jasinskio'));
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.query).toBe('14a-37 && jasinskio || mindaugo');
  });

  it('shows the carried word under the pointer while dragging, and only the X removes it', () => {
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, query: 'a1 && b2' } }} onClose={() => {}} />);
    dragTo(screen.getByText('b2'), null, { up: false });
    expect(screen.getByTestId('view-query-ghost').textContent).toBe('b2');
    fireEvent.pointerUp(document.querySelector('[data-drop="w:0:1"]'), { clientX: 50, clientY: 40 });
    expect(screen.queryByTestId('view-query-ghost')).toBeNull();
    // A plain press on the word is not a deletion; its X is.
    fireEvent.click(screen.getByText('a1'));
    expect(screen.getByText('a1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'common.remove a1' }));
    expect(screen.queryByText('a1')).toBeNull();
  });

  it('senders combine with AND and OR like the query words, and save in the same notation', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    const input = screen.getByTestId('view-sender');
    fireEvent.change(input, { target: { value: 'acme && billing' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByTestId('view-sender-or'));
    fireEvent.change(input, { target: { value: 'Ann Lee' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.sender).toBe('acme && billing || Ann Lee');
  });

  it('a sender saved before groups reopens as one name, and a word never drops into the other field', () => {
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, query: 'invoice || receipt', sender: 'Ann Lee' } }} onClose={() => {}} />);
    expect(screen.getByTestId('view-sender-group-0').textContent).toContain('Ann Lee');
    // Carried out of the query's second box and let go over the sender's
    // first: read as the query's own box 0, it would AND the two words.
    dragTo(screen.getByText('receipt'), screen.getByTestId('view-sender-group-0'));
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    const [saved] = useViewStoreMock.getState().saveView.mock.calls[0];
    expect(saved.def.sender).toBe('Ann Lee');
    expect(saved.def.query).toBe('invoice || receipt');
  });

  it('a calendar range replaces the rolling window and the dates, and reopens on itself', () => {
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, withinDays: 30 } }} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('view-within'), { target: { value: 'lastMonth' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    const [saved] = useViewStoreMock.getState().saveView.mock.calls[0];
    expect(saved.def).toMatchObject({ range: 'lastMonth', withinDays: null, dateFrom: null, dateTo: null });
    cleanup();
    render(<ViewEditor view={{ ...MINE, def: saved.def }} onClose={() => {}} />);
    expect(screen.getByTestId('view-within').value).toBe('lastMonth');
  });

  it('a day an older version kept as its UTC midnight still shows as that day', () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    onTestFinished(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
    const at = (text) => Date.parse(text) / 1000;
    const kept = { dateFrom: at('2026-01-05T00:00:00Z'), dateTo: at('2026-01-31T00:00:00Z') };
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, ...kept } }} onClose={() => {}} />);
    expect(screen.getByTestId('view-date-from').value).toBe('2026-01-05');
    expect(screen.getByTestId('view-date-to').value).toBe('2026-01-31');
  });

  it('the dates are the days of this computer: the last one counts whole, an untouched one is kept as it was', () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    onTestFinished(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
    const at = iso => Date.parse(iso) / 1000;
    const dateFrom = at('2026-01-05T15:30:00-05:00');
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, dateFrom, dateTo: at('2026-01-31T23:59:59-05:00') } }} onClose={() => {}} />);
    expect(screen.getByTestId('view-date-from').value).toBe('2026-01-05');
    expect(screen.getByTestId('view-date-to').value).toBe('2026-01-31');
    fireEvent.change(screen.getByTestId('view-date-to'), { target: { value: '2026-02-03' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    const [saved] = useViewStoreMock.getState().saveView.mock.calls[0];
    expect(saved.def).toMatchObject({ dateFrom, dateTo: at('2026-02-03T23:59:59-05:00') });
  });

  it('a rolling window still saves as days, with no range', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('view-within'), { target: { value: '90' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def).toMatchObject({ range: null, withinDays: 90 });
  });

  it('a tri-state filter can go back to not caring', () => {
    render(<ViewEditor view={{ ...MINE, def: { ...MINE.def, unread: true } }} onClose={() => {}} />);
    expect(screen.getByTestId('view-unread-yes').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('view-unread-any'));
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.unread).toBe(null);
  });

  it('narrows on a custom field value', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('view-field-f1'), { target: { value: 'hi' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.fields)
      .toEqual([{ fieldId: 'f1', op: 'is', value: 'hi' }]);
  });

  it('chooses the icon and account filters with buttons', () => {
    useMailStoreMock.setState({ accounts: [
      { id: 'acct-1', email: 'one@example.test' },
      { id: 'acct-2', email: 'two@example.test' },
    ] });
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('view-icon-paperclip'));
    fireEvent.click(screen.getByTestId('view-account-acct-2'));
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    const [saved] = useViewStoreMock.getState().saveView.mock.calls[0];
    expect(saved.icon).toBe('paperclip');
    expect(saved.def.accounts).toEqual(['acct-2']);
  });

  it('saves an arbitrary emoji and reopens with it selected', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    expect(screen.getAllByTestId(/^view-icon-(reply|inbox|paperclip|tag|star)$/).slice(0, 3)
      .map(button => button.dataset.testid)).toEqual(['view-icon-reply', 'view-icon-inbox', 'view-icon-paperclip']);
    fireEvent.change(screen.getByTestId('view-emoji'), { target: { value: '🧑🏽‍💻' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    const [saved] = useViewStoreMock.getState().saveView.mock.calls[0];
    expect(saved.icon).toBe('emoji:🧑🏽‍💻');
    cleanup();
    render(<ViewEditor view={saved} onClose={() => {}} />);
    expect(screen.getByTestId('view-emoji').value).toBe('🧑🏽‍💻');
  });

  it('offers emojis to pick while the emoji field is focused', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    expect(screen.queryByTestId('view-emoji-picker')).toBeNull();
    fireEvent.focus(screen.getByTestId('view-emoji'));
    fireEvent.click(screen.getByTestId('view-emoji-picker').querySelector('button'));
    expect(screen.queryByTestId('view-emoji-picker')).toBeNull();
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].icon).toBe('emoji:📥');
  });

  it('keeps the picker open while focus moves into it, closes when it leaves', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    const input = screen.getByTestId('view-emoji');
    fireEvent.focus(input);
    const first = screen.getByTestId('view-emoji-picker').querySelector('button');
    fireEvent.blur(input, { relatedTarget: first });
    expect(screen.getByTestId('view-emoji-picker')).toBeTruthy();
    fireEvent.blur(first, { relatedTarget: screen.getByTestId('view-name') });
    expect(screen.queryByTestId('view-emoji-picker')).toBeNull();
  });

  /// Read back as a bare value, a saved `isNot` reopened as `is` — the editor
  /// then saved the opposite of what the view said.
  it('reopens a saved condition on the operator it was saved with', () => {
    const view = { ...MINE, def: { ...MINE.def, fields: [{ fieldId: 'f1', op: 'isNot', value: 'hi' }] } };
    render(<ViewEditor view={view} onClose={() => {}} />);
    expect(screen.getByTestId('view-field-op-f1').value).toBe('isNot');
    expect(screen.getByTestId('view-field-f1').value).toBe('hi');
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.fields)
      .toEqual([{ fieldId: 'f1', op: 'isNot', value: 'hi' }]);
  });

  it('keeps a condition that needs no value at all', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('view-field-op-f1'), { target: { value: 'isEmpty' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.fields)
      .toEqual([{ fieldId: 'f1', op: 'isEmpty' }]);
  });

  it('a field nobody touched narrows nothing', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.fields).toEqual([]);
  });

  it('groups the view by a field, and reopens on it', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    expect(screen.getByTestId('view-group').value).toBe('');
    fireEvent.change(screen.getByTestId('view-group'), { target: { value: 'field:f1' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    const [saved] = useViewStoreMock.getState().saveView.mock.calls[0];
    expect(saved.def.group).toBe('field:f1');

    cleanup();
    render(<ViewEditor view={saved} onClose={() => {}} />);
    expect(screen.getByTestId('view-group').value).toBe('field:f1');
  });

  it('saves whether the view opens with its timeline shown', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    expect(screen.getByTestId('view-show-timeline').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByTestId('view-show-timeline'));
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].def.showTimeline).toBe(true);
  });

  it('reopens with the timeline choice it was saved with', () => {
    const view = { ...MINE, def: { ...MINE.def, showTimeline: true } };
    render(<ViewEditor view={view} onClose={() => {}} />);
    expect(screen.getByTestId('view-show-timeline').getAttribute('aria-checked')).toBe('true');
  });

  it('a starter keeps its own name when none is typed', () => {
    render(<ViewEditor view={STARRED} onClose={() => {}} />);
    expect(screen.getByTestId('view-name').value).toBe('');
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].name).toBe('');
  });

  it('a new view opens with an empty name, keeps its stand-in when none is typed', () => {
    const fresh = { ...MINE, name: 'views.new', def: {} };
    render(<ViewEditor view={fresh} isNew onClose={() => {}} />);
    const field = screen.getByTestId('view-name');
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('views.new');
    expect(document.activeElement).toBe(field);
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView.mock.calls[0][0].name).toBe('views.new');
  });

  it('will not leave a view the user made with no name at all', () => {
    render(<ViewEditor view={MINE} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('view-name'), { target: { value: '   ' } });
    fireEvent.submit(screen.getByTestId('view-editor-form'));
    expect(useViewStoreMock.getState().saveView).not.toHaveBeenCalled();
  });

  it('deletes only after modal confirmation', async () => {
    const onClose = vi.fn();
    render(<ViewEditor view={MINE} onClose={onClose} />);
    expect(screen.getByTestId('view-delete').className).toContain('text-mail-danger');
    fireEvent.click(screen.getByTestId('view-delete'));
    expect(useViewStoreMock.getState().deleteView).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'views.deleteConfirm' }).className).toContain('bg-mail-danger-fill');
    fireEvent.click(screen.getAllByRole('button', { name: 'common.cancel' }).at(-1));
    expect(useViewStoreMock.getState().deleteView).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('view-delete'));
    fireEvent.click(screen.getByRole('button', { name: 'views.deleteConfirm' }));
    expect(useViewStoreMock.getState().deleteView).toHaveBeenCalledWith('v1');
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
  });

});
