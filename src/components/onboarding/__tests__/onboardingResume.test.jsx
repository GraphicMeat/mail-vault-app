// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useMailStore } from '../../../stores/mailStore';
import { setLocale } from '../../../i18n/index.js';
import * as keychainSession from '../../../services/keychainSession';
import { onboardingSteps } from '../steps.js';
import '../../../services/workflows/bindStoreActions';

// Same stubs as onboardingBack.test.jsx: the shell's flow is under test.
vi.mock('../Splash', () => ({ Splash: ({ onContinue }) => <button data-testid="go" onClick={onContinue}>splash</button> }));
vi.mock('../StorageStep', () => ({ StorageStep: ({ onContinue }) => <button data-testid="go" onClick={onContinue}>storage</button> }));
vi.mock('../AccountStep', () => ({ AccountStep: ({ onSkip }) => <button data-testid="go" onClick={onSkip}>account</button> }));

const { Onboarding } = await import('../../Onboarding');
const { OnboardingResumePrompt } = await import('../OnboardingResumePrompt');

const STEPS = onboardingSteps(0);
const currentStep = () => STEPS.find(s => document.querySelector(`[data-testid="onboarding-${s}"]`));
const prompt = () => screen.queryByTestId('onboarding-resume-prompt');
const state = () => useSettingsStore.getState();

beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  await setLocale('en');
  keychainSession.recordOutcome('granted');
});
afterEach(cleanup);

describe('skipping onboarding', () => {
  it('finishes the tour from any step and remembers where', () => {
    render(<Onboarding />);
    fireEvent.click(screen.getByTestId('go'));
    expect(currentStep()).toBe('storage');
    fireEvent.click(screen.getByTestId('onboarding-skip'));
    expect(state().onboardingComplete).toBe(true);
    expect(state().onboardingSkippedAt).toBe('storage');
  });

  it('resumes at the skipped step, and finishing clears it', () => {
    act(() => state().skipOnboarding('storage'));
    act(() => state().resumeOnboarding());
    render(<Onboarding />);
    expect(currentStep()).toBe('storage');
    fireEvent.click(screen.getByTestId('go'));
    expect(currentStep()).toBe('account');
    fireEvent.click(screen.getByTestId('go'));
    expect(state().onboardingComplete).toBe(true);
    expect(state().onboardingSkippedAt).toBe(null);
  });

  // A tour skipped at a step that has since left the flow (appearance, say).
  it('starts over when the skipped step no longer exists', () => {
    act(() => state().skipOnboarding('appearance'));
    act(() => state().resumeOnboarding());
    render(<Onboarding />);
    expect(currentStep()).toBe('splash');
  });

  it('offers no skip on the last step, where "I\'ll do this later" already finishes', () => {
    act(() => state().skipOnboarding('account'));
    act(() => state().resumeOnboarding());
    render(<Onboarding />);
    expect(currentStep()).toBe('account');
    expect(screen.queryByTestId('onboarding-skip')).toBeNull();
  });
});

// Help > Reset onboarding (setOnboardingComplete(false)) is a fresh start, not
// a resume: a tour skipped earlier must not pull it to the skipped step, nor
// bring the resume invitation back after it.
describe('resetting onboarding after a skip', () => {
  it('forgets the skipped step and starts on the first screen', () => {
    act(() => state().skipOnboarding('storage'));
    act(() => state().setOnboardingComplete(false));
    expect(state().onboardingSkippedAt).toBe(null);
    render(<Onboarding />);
    expect(currentStep()).toBe('splash');
  });
});

describe('OnboardingResumePrompt', () => {
  it('stays away for a finished tour', () => {
    act(() => state().setOnboardingComplete(true));
    render(<OnboardingResumePrompt />);
    expect(prompt()).toBeNull();
  });

  it('stays away for a tour skipped at a step the tour no longer has', () => {
    // Skipped on an older version at its Appearance step: resuming would only replay the language screen.
    act(() => state().skipOnboarding('appearance'));
    render(<OnboardingResumePrompt />);
    expect(prompt()).toBeNull();
  });

  it('stays away once accounts exist, where the tour is the language screen alone', () => {
    act(() => state().skipOnboarding('storage'));
    useMailStore.setState({ accounts: [{ id: 'a1', email: 'a@example.test' }] });
    render(<OnboardingResumePrompt />);
    expect(prompt()).toBeNull();
    useMailStore.setState({ accounts: [] });
  });

  it('waits for the workspace', () => {
    act(() => state().skipOnboarding('storage'));
    const view = render(<OnboardingResumePrompt ready={false} />);
    expect(prompt()).toBeNull();
    view.rerender(<OnboardingResumePrompt ready />);
    expect(prompt()).not.toBeNull();
  });

  it('carries on with the tour', () => {
    act(() => state().skipOnboarding('storage'));
    render(<OnboardingResumePrompt />);
    fireEvent.click(screen.getByTestId('onboarding-resume'));
    expect(state().onboardingComplete).toBe(false);
    expect(state().onboardingSkippedAt).toBe('storage');
  });

  it('comes back next launch when closed, never again when told so', async () => {
    act(() => state().skipOnboarding('storage'));
    const first = render(<OnboardingResumePrompt />);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(state().onboardingResumeDismissed).toBe(false);
    first.unmount();

    const second = render(<OnboardingResumePrompt />);
    expect(prompt()).not.toBeNull();
    fireEvent.click(screen.getByTestId('onboarding-resume-never'));
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(state().onboardingResumeDismissed).toBe(true);
    second.unmount();

    render(<OnboardingResumePrompt />);
    expect(prompt()).toBeNull();
  });
});
