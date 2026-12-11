// src/components/onboarding/__tests__/onboardingBack.test.jsx
// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { onboardingSteps } from '../steps.js';
import { Onboarding } from '../../Onboarding';

// The step components pull in stores, screenshots and framer-motion. The flow
// under test is the shell's — which step is showing and how the back control
// moves between them — so the steps are stubbed down to their testid and their
// one outgoing call.
vi.mock('../Splash', () => ({
  Splash: ({ onContinue }) => <button data-testid="go" onClick={onContinue}>splash</button>,
}));
vi.mock('../StorageStep', () => ({
  StorageStep: ({ onContinue, onBusyChange }) => (
    <>
      <button data-testid="go" onClick={onContinue}>storage</button>
      <button data-testid="storage-busy" onClick={() => onBusyChange?.(true)}>busy</button>
      <button data-testid="storage-idle" onClick={() => onBusyChange?.(false)}>idle</button>
    </>
  ),
}));
vi.mock('../AccountStep', () => ({
  AccountStep: ({ onSkip }) => <button data-testid="go" onClick={onSkip}>account</button>,
}));

const setOnboardingComplete = vi.fn();
let accounts = [];

vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: (sel) => sel({ setOnboardingComplete }),
}));
vi.mock('../../../stores/accountStore', () => ({
  useAccountStore: (sel) => sel({ accounts }),
}));

beforeEach(() => { accounts = []; setOnboardingComplete.mockClear(); });
afterEach(cleanup);

// The shell stamps the live step on its own root as `onboarding-<step>`, which
// is also the selector the e2e harness keys on.
const STEPS = onboardingSteps(0);
const currentStep = () =>
  STEPS.find(s => document.querySelector(`[data-testid="onboarding-${s}"]`));

// The stubbed steps advance via their own button.
const advance = () => fireEvent.click(screen.getByTestId('go'));

describe('onboarding back button', () => {
  it('announces completion only when the final choice is made', () => {
    const onComplete = vi.fn();
    render(<Onboarding onComplete={onComplete} />);
    advance();
    advance();
    expect(currentStep()).toBe('account');
    expect(onComplete).not.toHaveBeenCalled();
    advance();
    expect(setOnboardingComplete).toHaveBeenCalledWith(true);
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it('is absent on the first step — there is nothing behind it', () => {
    render(<Onboarding />);
    expect(currentStep()).toBe('splash');
    expect(screen.queryByTestId('onboarding-back')).toBeNull();
  });

  it('appears once the flow has moved and returns to the previous step', () => {
    render(<Onboarding />);
    advance();
    expect(currentStep()).toBe('storage');

    fireEvent.click(screen.getByTestId('onboarding-back'));
    expect(currentStep()).toBe('splash');
    expect(screen.queryByTestId('onboarding-back')).toBeNull();
  });

  it('walks the whole flow backwards without falling off the start', () => {
    render(<Onboarding />);
    advance();
    advance();
    expect(currentStep()).toBe('account');

    // One more press than there are steps: the first index must clamp, not go
    // negative and render nothing.
    for (let i = 0; i < onboardingSteps(0).length + 1; i++) {
      const back = screen.queryByTestId('onboarding-back');
      if (back) fireEvent.click(back);
    }
    expect(currentStep()).toBe('splash');
  });

  // A replay is the splash alone: nothing behind it, nothing to go back to.
  it('has nothing to go back to on a replay', () => {
    accounts = [{ id: 'a1' }];
    render(<Onboarding />);
    expect(currentStep()).toBe('splash');
    expect(screen.queryByTestId('onboarding-back')).toBeNull();
  });

  it('does not finish onboarding by going back', () => {
    render(<Onboarding />);
    advance();
    fireEvent.click(screen.getByTestId('onboarding-back'));
    expect(setOnboardingComplete).not.toHaveBeenCalled();
  });

  // Continue already waits for a vault move; Back and Skip tour are the other
  // ways off the step, and leaving mid-copy adds an account while the mail is
  // between two folders.
  it('holds Back and Skip tour while the storage step moves the vault', () => {
    render(<Onboarding />);
    advance();
    expect(currentStep()).toBe('storage');
    fireEvent.click(screen.getByTestId('storage-busy'));
    expect(screen.getByTestId('onboarding-back').disabled).toBe(true);
    expect(screen.getByTestId('onboarding-skip').disabled).toBe(true);
    fireEvent.click(screen.getByTestId('storage-idle'));
    expect(screen.getByTestId('onboarding-back').disabled).toBe(false);
    expect(screen.getByTestId('onboarding-skip').disabled).toBe(false);
  });
});
