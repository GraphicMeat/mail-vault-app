// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { pickEmail } from '../../../test/pickEmail';
import { daemonCall } from '../../../services/daemonClient';
import { useFieldStore } from '../../../stores/fieldStore';
import { FieldsSettings } from '../FieldsSettings';

// Keep the real editor, translator, account selector and field store. Only the
// RPC boundary and the mailbox context are supplied by the test.
vi.mock('../../../services/daemonClient', () => ({ daemonCall: vi.fn() }));
vi.mock('../../../stores/mailStore', async () => {
  const { create } = await import('zustand');
  return {
    useMailStore: create(() => ({
      accounts: [{ id: 'a', email: 'a@example.test' }, { id: 'b', email: 'b@example.test' }],
      activeAccountId: 'a',
    })),
  };
});

afterEach(() => {
  cleanup();
  useFieldStore.setState({ fields: {}, byRow: {} });
  daemonCall.mockReset();
});

const field = {
  id: 'stage', name: 'Review', kind: 'select', position: 0, scope: 'b',
  options: [{ id: 'ready', label: 'Ready', color: '#338855' }],
};

it('persists a renamed field and new choice to the picked account and reads both back on a fresh mount', async () => {
  let saved = field;
  daemonCall.mockImplementation(async (method, params) => {
    if (method === 'fields.list') return params.accountId === 'b' ? [structuredClone(saved)] : [];
    if (method !== 'fields.save') throw new Error(method);
    saved = structuredClone(params.field);
    return saved;
  });
  render(<FieldsSettings />);
  pickEmail('fields-account', 'b');
  const name = await screen.findByRole('textbox', { name: 'Rename Review' });
  name.focus();
  fireEvent.change(name, { target: { value: '  Approval  ' } });
  fireEvent.keyDown(name, { key: 'Enter' });
  await screen.findByRole('textbox', { name: 'Rename Approval' });
  fireEvent.change(screen.getByTestId('new-option-stage'), { target: { value: 'Revisit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(useFieldStore.getState().fields.b[0].options).toHaveLength(2));
  const renamed = { ...field, name: 'Approval' };
  expect(daemonCall.mock.calls.filter(([method]) => method === 'fields.save')).toEqual([
    ['fields.save', { field: renamed }],
    ['fields.save', { field: {
      ...renamed, options: [...field.options, { id: expect.any(String), label: 'Revisit', color: '' }],
    } }],
  ]);
  expect(useFieldStore.getState().fields.a).toEqual([]);
  cleanup();
  useFieldStore.setState({ fields: {} });
  render(<FieldsSettings />);
  pickEmail('fields-account', 'b');
  expect((await screen.findByRole('textbox', { name: 'Rename Approval' })).value).toBe('Approval');
  expect(screen.getByDisplayValue('Revisit')).toBeTruthy();
});

it('restores the saved name and reports a rejected rename', async () => {
  daemonCall.mockImplementation(async (method, params) => {
    if (method === 'fields.list') return params.accountId === 'b' ? [field] : [];
    throw new Error('Duplicate field name');
  });
  render(<FieldsSettings />);
  pickEmail('fields-account', 'b');
  const input = await screen.findByRole('textbox', { name: 'Rename Review' });
  fireEvent.change(input, { target: { value: 'Duplicate' } });
  fireEvent.blur(input);
  expect((await screen.findByRole('alert')).textContent).toMatch(/save/i);
  expect(screen.getByDisplayValue('Review')).toBeTruthy();
});
