// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RichTextEditor } from '../RichTextEditor';

afterEach(cleanup);

// Bold on an empty line changes no text, so onUpdate never fires and nothing
// but the editor's own transaction can redraw the toolbar.
it('lights Bold when it is turned on with nothing typed, and puts it out again', async () => {
  render(<RichTextEditor content="" onUpdate={() => {}} />);
  const bold = await screen.findByTitle(/^Bold/);
  await act(() => new Promise(resolve => setTimeout(resolve, 50))); // mount renders are over
  expect(bold.className).not.toContain('text-mail-accent-text');

  await act(async () => { fireEvent.mouseDown(bold); });
  expect(bold.className).toContain('text-mail-accent-text');

  await act(async () => { fireEvent.mouseDown(bold); });
  expect(bold.className).not.toContain('text-mail-accent-text');
});
