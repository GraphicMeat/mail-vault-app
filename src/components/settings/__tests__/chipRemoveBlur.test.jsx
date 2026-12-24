// @vitest-environment jsdom

// Clicking a chip's X moves the focus from the input to that button before the click lands (React
// Aria focuses it on press, mouse and touch alike). A field that commits its typed text on blur
// must leave it alone then: the account group field saved it as a new, empty group.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';

// What both apps ship (scripts/aria-workspace.mjs), then the plain fallback.
const rendering = vi.hoisted(() => ({ aria: true }));
vi.mock('../views/TypeaheadChipsView', async (original) => {
  const plain = await original();
  const aria = await import('../../../ui/workspace/screens');
  return { TypeaheadChipsView: (props) => React.createElement((rendering.aria ? aria : plain).TypeaheadChipsView, props) };
});

const { AccountGroupField } = await import('../AccountGroupField');
const { ViewEditorView } = await import('../views/ViewEditorView');
const { useMailStore } = await import('../../../stores/mailStore');
const { useSettingsStore } = await import('../../../stores/settingsStore');

const accounts = [{ id: 'a', name: 'Alice', email: 'alice@example.test' }, { id: 'b', name: 'Bob', email: 'bob@example.test' }];
beforeEach(() => {
  vi.stubGlobal('CSS', { ...globalThis.CSS, escape: String }); // jsdom has none, React Aria's list asks
  useSettingsStore.setState({ accountGroups: { a: 'Personal', b: 'Work' }, accountGroupList: [], accountGroupColors: {} });
  useMailStore.setState({ accounts });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const type = (input, text) => { input.focus(); fireEvent.change(input, { target: { value: text } }); };
const press = (button) => { button.focus(); fireEvent.click(button); };

describe.each([['React Aria', true], ['plain', false]])('%s chips', (_name, aria) => {
  beforeEach(() => { rendering.aria = aria; });

  it('X on the account group chip clears the group and creates none', () => {
    render(<AccountGroupField accountId="a" />);
    const input = screen.getByRole('combobox', { name: 'Group' });
    type(input, 'Draft');
    press(screen.getByTestId('account-group-chip'));
    const { accountGroups, accountGroupList } = useSettingsStore.getState();
    expect(accountGroups).toEqual({ b: 'Work' });
    expect(accountGroupList).not.toContain('Draft');
    expect(input.value).toBe('');
  });

  it('leaving the account group field still commits the typed text', () => {
    render(<><AccountGroupField accountId="a" /><button type="button">Elsewhere</button></>);
    type(screen.getByRole('combobox', { name: 'Group' }), 'Study');
    screen.getByText('Elsewhere').focus();
    expect(useSettingsStore.getState().accountGroups.a).toBe('Study');
  });

  it.each([['typeahead', async () => []], ['plain input', undefined]])('X on a query word leaves the typed one alone (%s)', (_kind, suggestTerms) => {
    render(<ViewEditorView view={{ id: 'v', name: 'V', def: { query: 'alpha || beta' } }} showPreview={false}
      suggestTerms={suggestTerms} onSave={async () => {}} onClose={() => {}} renderConfirm={() => null} />);
    const input = screen.getByTestId('view-query');
    type(input, 'gamma');
    press(screen.getByRole('button', { name: 'Remove alpha' }));
    expect([...document.querySelectorAll('.view-query-key')].map(word => word.textContent)).toEqual(['beta']);
    expect(input.value).toBe('gamma');
  });
});
