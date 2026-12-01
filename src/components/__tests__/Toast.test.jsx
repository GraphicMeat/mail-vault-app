// @vitest-environment jsdom

// A toast floats over the message list. A see-through ground (`bg-…/10`) let the
// rows' text show through the toast's own words, so every type sits on its
// opaque tint token instead.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { Toast } from '../Toast';

vi.mock('framer-motion', () => ({
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, initial, animate, exit, transition, ...props }, ref) =>
      React.createElement('div', { ...props, ref }, children)),
  }),
  AnimatePresence: ({ children }) => children,
}));

afterEach(cleanup);

const TINT = { error: 'danger', success: 'success', info: 'accent', warning: 'warning' };

describe('Toast', () => {
  for (const [type, role] of Object.entries(TINT)) {
    it(`${type} sits on the opaque ${role} tint, never a translucent ground`, () => {
      render(<Toast type={type} message="Could not connect" duration={0} onClose={() => {}} />);
      const shell = screen.getByText('Could not connect').closest(`[role="${type === 'error' ? 'alert' : 'status'}"]`);
      expect(shell).not.toBeNull();
      expect(shell.className).toContain(`bg-mail-${role}-tint`);
      expect(shell.className).not.toMatch(/\bbg-[\w-]+\/\d+/);
    });
  }
});
