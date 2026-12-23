// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../ChatSenderList', () => ({ ChatSenderList: ({ onSelectSender }) => (
  <button onClick={() => onSelectSender({ email: 'ana@example.com' })}>people</button>) }));
vi.mock('../ChatTopicsList', () => ({ ChatTopicsList: ({ onBack }) => <button onClick={onBack}>topics</button> }));
vi.mock('../ChatBubbleView', () => ({ ChatBubbleView: () => null }));
vi.mock('../../utils/emailParser', async (real) => ({
  ...await real(), groupByCorrespondent: () => new Map([['ana@example.com', { email: 'ana@example.com', emails: [] }]]),
}));
const { ChatViewWrapper } = await import('../ChatViewWrapper');

const root = document.documentElement;
afterEach(() => { cleanup(); delete root.dataset.fold; });

it('keeps the people beside their topics where a reader stands beside the list', async () => {
  root.dataset.fold = 'open';
  render(<ChatViewWrapper />);
  fireEvent.click(screen.getByText('people'));
  expect(await screen.findByText('topics')).toBeTruthy();
  expect(screen.getByText('people')).toBeTruthy();
  // Folded, one at a time again, at the same place.
  act(() => { root.dataset.fold = 'closed'; window.dispatchEvent(new Event('resize')); });
  await vi.waitFor(() => expect(screen.queryByText('people')).toBe(null));
  expect(screen.getByText('topics')).toBeTruthy();
});

it('names the reply button of a bubble', () => {
  const source = readFileSync('src/components/ChatBubbleView.jsx', 'utf8');
  expect(source).toMatch(/onClick=\{onReply\}\s*aria-label=\{t\('chat\.bubble\.reply'\)\}/);
});

it('gives Compose one look on a foldable, with the strip and without it', () => {
  const fold = readFileSync('src/styles/fold.css', 'utf8');
  expect(fold).toMatch(/:root\[data-fold\] \.compact-actions \.compact-compose \{[^}]*background: var\(--fold-glass\);[^}]*color: var\(--mail-text\);/);
});
