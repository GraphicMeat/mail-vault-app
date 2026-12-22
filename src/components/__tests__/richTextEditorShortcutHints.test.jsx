// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { RichTextEditor } from '../RichTextEditor';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const boldTitle = async (platform) => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
  render(<RichTextEditor content="" onUpdate={() => {}} />);
  return (await screen.findByTitle(/^Bold/)).title;
};

it('names the key the platform uses', async () => {
  expect(await boldTitle('MacIntel')).toBe('Bold (⌘B)');
  cleanup();
  expect(await boldTitle('Win32')).toBe('Bold (Ctrl+B)');
});
