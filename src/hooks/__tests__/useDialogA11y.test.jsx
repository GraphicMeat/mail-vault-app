// @vitest-environment jsdom
// The hook's own focus is for a user who is not typing yet: it never takes it from a field.
import { afterEach, expect, it } from 'vitest';
import React, { useEffect, useRef } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { useDialogA11y } from '../useDialogA11y';

afterEach(() => { cleanup(); document.body.replaceChildren(); });

// `early`: the field is tapped after the first paint and before the dialog's own effect.
function Subject({ early }) {
  const ref = useRef(null);
  useEffect(() => { if (early) ref.current.focus(); }, [early]);
  return <input ref={ref} data-testid="subject" />;
}
function Dialog({ early }) {
  const ref = useDialogA11y(true);
  return <div ref={ref}><input data-autofocus data-testid="to" /><Subject early={early} /></div>;
}

it('starts in the marked field, and leaves a field tapped before that alone', () => {
  const { unmount } = render(<Dialog />);
  expect(document.activeElement).toBe(screen.getByTestId('to'));
  unmount();
  render(<Dialog early />);
  expect(document.activeElement).toBe(screen.getByTestId('subject'));
});

it('gives the focus back when it closes, unless the user types elsewhere by then', () => {
  const [opener, field] = ['button', 'input'].map((tag) => document.body.appendChild(document.createElement(tag)));
  opener.focus();
  let dialog = render(<Dialog />);
  dialog.unmount();
  expect(document.activeElement).toBe(opener);
  dialog = render(<Dialog />);
  field.focus();
  dialog.unmount();
  expect(document.activeElement).toBe(field);
});
