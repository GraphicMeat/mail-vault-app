// @vitest-environment jsdom
// Desktop's onboarding resume and refresh prompts on the phone (onboarding/TourPrompts.jsx): a tour
// skipped is offered again on each launch until continued or "Don't show this again"; an install
// that never saw the tour (accounts already there) is offered it once.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const { default: TourPrompts, tourPrompt, markTourSkipped, markTourFinished, markTourAutoCompleted } = await import('../onboarding/TourPrompts.jsx');
const { t } = await import('../i18n.js');

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('tourPrompt', () => {
  it('resume after a skip, refresh once for an install that never saw the tour, else nothing', () => {
    expect(tourPrompt({})).toBe(null);
    expect(tourPrompt({ skippedAt: 1 })).toBe('resume');
    expect(tourPrompt({ skippedAt: 1, resumeDismissed: true })).toBe(null);
    expect(tourPrompt({ autoCompleted: true })).toBe('refresh');
    expect(tourPrompt({ autoCompleted: true, refreshSeen: true })).toBe(null);
  });

  it('a finished tour clears the skip', () => {
    markTourSkipped();
    expect(tourPrompt()).toBe('resume');
    markTourFinished();
    expect(tourPrompt()).toBe(null);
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

  it('offers the tour once to an install that skipped it by having accounts', () => {
    markTourAutoCompleted();
    const onTour = vi.fn();
    const first = render(<TourPrompts onTour={onTour} />);
    expect(screen.getByText(t('onboarding.refreshTitle'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('onboarding.refreshRestart') }));
    expect(onTour).toHaveBeenCalled();
    first.unmount();
    render(<TourPrompts onTour={vi.fn()} />);
    expect(screen.queryByText(t('onboarding.refreshTitle'))).toBeNull();
  });
});
