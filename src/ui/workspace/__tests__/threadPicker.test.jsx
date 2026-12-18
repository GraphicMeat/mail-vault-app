// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { ThreadPicker } from '../controls';

// The thread mode button says which mode is on: each mode has its own glyph, and its name stays
// readable in a narrow list (cut short with an ellipsis, never hidden).
const options = [
  { id: 'grouped', text: 'Threads' },
  { id: 'expandable', text: 'Expandable threads' },
  { id: 'flat', text: 'Messages' },
];
const glyph = (value) => {
  const { container, unmount } = render(<ThreadPicker label="Conversations" value={value} options={options} onChange={() => {}} />);
  const cls = container.querySelector('.thread-picker-icon').getAttribute('class');
  unmount();
  return cls;
};

describe('thread mode picker', () => {
  it('draws a different glyph for each mode', () => {
    expect(new Set(options.map((o) => glyph(o.id))).size).toBe(3);
  });

  it('keeps the mode name visible in a narrow list', () => {
    const css = readFileSync('src/ui/workspace/responsive.css', 'utf8');
    const narrow = css.slice(css.indexOf('.thread-picker-icon { display: none; }'), css.indexOf('@container mail-list (max-width: 500px)'));
    expect(narrow).not.toMatch(/button span \{[^}]*clip-path/);
  });
});
