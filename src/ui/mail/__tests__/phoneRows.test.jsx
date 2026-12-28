// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ListEditBar } from '../ListActions.jsx';

const read = (path) => readFileSync(path, 'utf8');

it('never offers to select 0 emails', () => {
  render(<ListEditBar selectionRows={[]} selectedEmailIds={new Set()} selKey={(email) => email.uid} setEmailsSelected={() => {}}
    setDatesOpen={() => {}} clearSelection={() => {}} setEditingList={() => {}} />);
  expect(document.body.textContent).not.toMatch(/\b0\b/);
  expect(screen.getByRole('button', { name: 'Select all' }).disabled).toBe(true);
});

// "Single line ... Adapts to two lines in narrow panes" (workspace.singleLineRowsHint).
it('draws single-line rows in two lines where the list is narrow', () => {
  const list = read('src/components/EmailList.jsx');
  expect(list).toMatch(/lines=\{previewLines\} compact=\{isCompact\}/);
  expect(list).toMatch(/\(\(isCompact \? 50 : 25\)/);
});

it('puts the labels under the icons where the setting asks for both', () => {
  const css = read('src/ui/workspace/responsive.css');
  expect(css).not.toMatch(/email-action-button > svg \+ span \{\s*display: none/);
  expect(css).toMatch(/\.email-action-button:has\(> svg \+ span\) \{[^}]*flex-direction: column/);
  // Not squeezed, or the bar counts one action too many and cuts its longest label ("Mark u...").
  expect(css).toMatch(/\.email-action-button:has\(> svg \+ span\) \{[^}]*flex: none/);
});

it('keeps a word chip and OR at their own size in the view editor', () => {
  expect(read('src/styles/settings.css')).toMatch(/:not\(:is\(\.view-query-key, \.view-query-or-token\) button\)/);
  expect(read('src/styles/settings.css')).not.toMatch(/button:has\(> svg:only-child\) \{ min-width: 44px/);
  expect(read('src/styles/touch.css')).toMatch(/:not\(\.mail-list button, \.local-mail-label button, \.view-query-key button\)/);
});

it('gives the billing address a line of its own on a phone', () => {
  expect(read('src/components/settings/BillingSettings.jsx')).toMatch(/className="flex flex-wrap gap-2">\s*(?:\{inStore[^\n]*\n\s*)?\{\/\* Like the compose[\s\S]{0,120}className="flex-1 min-w-\[200px\]"/);
  // Name and address do not fit one phone line: the closed field says the address, the list says both.
  const screens = read('src/ui/workspace/screens.jsx');
  expect(screens).toMatch(/field: import\.meta\.env\.ARIA_PHONE && address \|\| undefined/);
  expect(screens).toMatch(/options\[current\]\?\.field \?\? options\[current\]\?\.label/);
});
