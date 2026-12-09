// @vitest-environment jsdom
//
// The link panel is a <form> in a portal. React bubbles its submit through the
// component tree, so inside Compose's <form onSubmit={handleSend}> a Save in the
// panel sent the message instead of linking the selected text.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, { get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))), has: () => true });
});
vi.mock('framer-motion', () => ({
  motion: new Proxy({}, { get: () => React.forwardRef(({ children, initial, animate, exit, ...props }, ref) => React.createElement('div', { ...props, ref }, children)) }),
  AnimatePresence: ({ children }) => children,
}));
vi.mock('../../stores/settingsStore', () => {
  const settings = { spellcheckEnabled: true, setSpellcheckEnabled: vi.fn() };
  const hook = vi.fn((selector) => selector(settings));
  hook.getState = () => settings;
  return { useSettingsStore: hook };
});

const { RichTextEditor } = await import('../RichTextEditor');

afterEach(cleanup);

describe('the link panel inside a form', () => {
  it('links the selection on Save without submitting the enclosing form', async () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    const editorRef = { current: null };
    render(
      <form onSubmit={onSubmit}>
        <RichTextEditor editorRef={editorRef} content="<p>hello world</p>" onUpdate={() => {}} />
      </form>
    );
    await waitFor(() => expect(editorRef.current).toBeTruthy());
    const editor = editorRef.current;
    act(() => { editor.commands.setTextSelection({ from: 1, to: 6 }); });

    fireEvent.mouseDown(screen.getByTitle('Insert Link'));
    const url = await screen.findByTestId('link-editor-url');
    fireEvent.change(url, { target: { value: 'https://example.com' } });
    fireEvent.click(screen.getByTestId('link-editor-save'));

    await waitFor(() => expect(editor.getHTML()).toContain('href="https://example.com"'));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
