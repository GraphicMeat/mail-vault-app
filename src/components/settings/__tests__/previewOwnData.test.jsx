// @vitest-environment jsdom
//
// The Appearance samples take the person's own messages (`messages`, `data`) so
// the daily tips can draw them over their mail; without them each draws the
// sample cast it always has, so Settings is unchanged.
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import * as Views from '../views/PreviewViews';

afterEach(cleanup);

const OWN = [
  { id: 'a', sender: 'Joanna Kim', subject: 'Lunch on Friday', snippet: 'Shall we try the new place?', date: new Date(2026, 11, 1, 9, 5) },
  { id: 'b', sender: 'Ravi Mehta', subject: 'Invoice 114', date: new Date(2026, 11, 1, 8, 0) },
  { id: 'c', sender: 'Mara Lind', subject: 'Weekend plans', date: new Date(2026, 10, 30, 18, 0) },
];
const text = (ui) => render(ui).container.textContent;
const SAMPLE = ['Nell Okafor', 'Studio plans'];
// A view this file needs, asserted first: a missing export fails on the assertion, not in render.
const view = (name) => { expect(typeof Views[name], name).toBe('function'); return Views[name]; };

describe('without data, the samples Settings draws are unchanged', () => {
  it('SampleRows draws Nell and Priya', () => {
    const shown = text(<Views.SampleRows previewLines={1} />);
    for (const word of [...SAMPLE, 'Priya Raines']) expect(shown).toContain(word);
  });

  it('the reading pane sample draws the sample cast', () => {
    const shown = text(<Views.WorkspacePreviewView setting="layoutMode" value="two-column" label="Reading pane" />);
    for (const word of [...SAMPLE, 'Shall we meet at two?']) expect(shown).toContain(word);
  });

  it('the conversations sample draws the sample thread', () => {
    const shown = text(<Views.ReadingPreview setting="threadMode" value="expandable" label="Conversations" />);
    for (const word of ['Nell, Rowan', 'Studio plans']) expect(shown).toContain(word);
  });

  it('the colour sample draws Nell and Priya', () => {
    const shown = text(<Views.ColorOptionPreview theme="dark" palette="indigo" />);
    for (const word of [...SAMPLE, 'Priya Raines']) expect(shown).toContain(word);
  });
});

describe('with data, the samples draw the person\'s own messages', () => {
  it('SampleRows draws the given rows, their preview text and a read row as read', () => {
    const { container } = render(<Views.SampleRows previewLines={2} messages={[{ ...OWN[0], read: true }, OWN[1]]} />);
    expect(container.textContent).toContain('Joanna Kim');
    expect(container.textContent).toContain('Lunch on Friday');
    expect(container.textContent).toContain('Shall we try the new place?');
    expect(container.textContent).not.toContain('Nell Okafor');
    const rows = container.querySelectorAll('.preview-message-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].dataset.read).toBe('true');
    expect(rows[1].dataset.read).toBeUndefined();
  });

  it('the reading pane draws the list and the reader from them', () => {
    const PanePreview = view('PanePreview');
    const { container } = render(<PanePreview below messages={OWN} />);
    expect(container.querySelector('.preview-mail-below')).not.toBeNull();
    const reader = container.querySelector('.preview-mail-reader');
    expect(reader.textContent).toContain('Lunch on Friday');
    expect(reader.textContent).toContain('Shall we try the new place?');
    expect(container.querySelector('.preview-mail-list').textContent).toContain('Joanna Kim');
    expect(container.textContent).not.toContain('Studio plans');
  });

  it('the conversations sample makes its thread of them', () => {
    const ThreadSample = view('ThreadSample');
    const shown = text(<ThreadSample value="grouped" messages={OWN} />);
    expect(shown).toContain('Joanna Kim');
    expect(shown).toContain('Lunch on Friday');
    expect(shown).toContain('Mara Lind');
    expect(shown).not.toContain('Nell');
  });

  it('the list sample draws them in the chosen look', () => {
    const ListSample = view('ListSample');
    const { container } = render(<ListSample singleLine density="compact" previewLines={1} messages={OWN} />);
    const rows = container.querySelector('.preview-message-rows');
    expect(rows.classList.contains('preview-single-line')).toBe(true);
    expect(rows.dataset.listDensity).toBe('compact');
    expect(rows.textContent).toContain('Joanna Kim');
  });

  it('the colour sample draws the given sender and subject', () => {
    const shown = text(<Views.ColorOptionPreview theme="light" palette="teal"
      data={{ title: 'Joanna Kim', subject: 'Lunch on Friday', second: 'Ravi Mehta' }} />);
    for (const word of ['Joanna Kim', 'Lunch on Friday', 'Ravi Mehta']) expect(shown).toContain(word);
    expect(shown).not.toContain('Nell Okafor');
  });
});
