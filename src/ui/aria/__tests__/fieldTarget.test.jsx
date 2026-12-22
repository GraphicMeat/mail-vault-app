// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Field } from '../fields';

afterEach(cleanup);

// Add Account reads `e.target.type` to keep ports numeric; without it a typed port reached the
// daemon as text and every account on a custom port was refused.
it('a number field tells its change handler it is a number field', () => {
  const onChange = vi.fn();
  render(<Field type="number" name="imapPort" value={993} aria-label="IMAP Port" onChange={onChange} />);
  const box = screen.getByRole('textbox', { name: 'IMAP Port' });
  fireEvent.change(box, { target: { value: '1143' } });
  fireEvent.blur(box);
  expect(onChange.mock.lastCall[0].target).toMatchObject({ name: 'imapPort', type: 'number', value: '1143' });
});
