// @vitest-environment jsdom
// A closed composer fades for about half a second. It covered the whole phone meanwhile, and the
// page under it stayed hidden, so Compose pressed right after a close was lost.
import { readFileSync } from 'node:fs';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { AnimatePresence, motion } from 'framer-motion';
import { afterEach, expect, it } from 'vitest';
import { ComposeLayer } from '../ComposeLayer';

afterEach(cleanup);

const Letter = ({ leaving }) => <motion.div exit={{ opacity: 0 }} data-testid="letter" data-leaving={leaving || undefined} />;

it('tells a composer that it is on its way out', () => {
  const App = ({ open }) => <AnimatePresence>{open && <ComposeLayer key="1" as={Letter} />}</AnimatePresence>;
  const { rerender } = render(<App open />);
  expect(screen.getByTestId('letter').dataset.leaving).toBeUndefined();
  rerender(<App open={false} />);
  expect(screen.getByTestId('letter').dataset.leaving).toBe('true');
});

it('gives the page back at once', () => {
  const compose = readFileSync('src/components/ComposeModal.jsx', 'utf8');
  expect(compose).toMatch(/leaving \? \{ pointerEvents: 'none' \}/);
  const css = readFileSync('src/preview/phone.css', 'utf8') + readFileSync('src/styles/fold.css', 'utf8');
  const hiding = css.match(/:has\(\.compose-window[^{]*\{/g);
  expect(hiding).toHaveLength(3);
  for (const rule of hiding) expect(rule).toContain(':has(.compose-window:not([data-leaving]))');
});
