// @vitest-environment jsdom
// Desktop's onboarding resume prompt on the phone (onboarding/TourPrompts.jsx): a tour skipped is
// offered again on each launch until continued or "Don't show this again". No refresh prompt.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const { default: TourPrompts, tourPrompt, markTourSkipped, markTourFinished } = await import('../onboarding/TourPrompts.jsx');
const { t } = await import('../i18n.js');

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('tourPrompt', () => {
  it('shows after a skip until dismissed for good', () => {
    expect(tourPrompt({})).toBe(false);
    expect(tourPrompt({ skippedAt: 1 })).toBe(true);
    expect(tourPrompt({ skippedAt: 1, resumeDismissed: true })).toBe(false);
  });

  it('a finished tour clears the skip', () => {
    markTourSkipped();
    expect(tourPrompt()).toBe(true);
    markTourFinished();
    expect(tourPrompt()).toBe(false);
  });
});

describe('TourPrompts', () => {
  it('continues a skipped tour', () => {
    markTourSkipped();
    const onTour = vi.fn();
    render(<TourPrompts onTour={onTour} />);
    expect(screen.getByText(t('onboarding.resumeTitle'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('onboarding.resumeContinue') }));
    expect(onTour).toHaveBeenCalled();
  });

  it("later comes back next launch; don't show again does not", () => {
    markTourSkipped();
    const first = render(<TourPrompts onTour={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: t('onboarding.resumeLater') }));
    expect(screen.queryByText(t('onboarding.resumeTitle'))).toBeNull();
    first.unmount();
    render(<TourPrompts onTour={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(t('onboarding.resumeNever')));
    fireEvent.click(screen.getByRole('button', { name: t('onboarding.resumeLater') }));
    cleanup();
    render(<TourPrompts onTour={vi.fn()} />);
    expect(screen.queryByText(t('onboarding.resumeTitle'))).toBeNull();
  });

  it('shows nothing to an install that never skipped the tour', () => {
    const { container } = render(<TourPrompts onTour={vi.fn()} />);
    expect(container.innerHTML).toBe('');
  });
});
