// @vitest-environment jsdom
// The phone build has no close X on the arrival: Continue and system Back leave it.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MailArrivalCelebration } from '../MailArrivalCelebration';

afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe('MailArrivalCelebration on the phone', () => {
  it('shows no close X, only Continue', () => {
    vi.stubEnv('ARIA_PHONE', 'true');
    render(<MailArrivalCelebration onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: /close/i })).toBeNull();
    expect(screen.getByRole('button', { name: /continue to mailvault/i })).toBeTruthy();
  });

  it('keeps the X on desktop', () => {
    render(<MailArrivalCelebration onClose={() => {}} />);
    expect(screen.getByRole('button', { name: /close/i })).toBeTruthy();
  });
});
