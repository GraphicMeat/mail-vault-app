// @vitest-environment jsdom
import React from 'react';
import { globSync, readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RemindIfNoReply } from '../RemindIfNoReply';

afterEach(cleanup);

// The build's buttons (reviewElements.js) keep a press to themselves, and on a touch screen send no
// mouse press at all: compose's reminder menu stayed open over the templates menu.
it('closes on a press on another button, which keeps the press to itself', () => {
  render(<>
    <RemindIfNoReply days={0} onChange={() => {}} isPremium={() => false} onUpgrade={() => {}} />
    <button onPointerDown={(e) => e.stopPropagation()}>Templates</button>
  </>);
  fireEvent.click(screen.getByTestId('compose-remind-toggle'));
  fireEvent.pointerDown(screen.getByTestId('compose-remind-panel'));
  expect(screen.getByTestId('compose-remind-panel')).toBeTruthy();
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Templates' }));
  expect(screen.queryByTestId('compose-remind-panel')).toBeNull();
});

it('no menu listens for a mouse press outside it that a button would keep', () => {
  const deaf = globSync('src/components/**/*.{js,jsx}')
    .filter((f) => !f.includes('__tests__') && /document\.addEventListener\('mousedown', \w+\)/.test(readFileSync(f, 'utf8')));
  expect(deaf).toEqual([]);
});
