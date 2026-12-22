// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useMailStore } from '../../../stores/mailStore';
import { setLocale } from '../../../i18n/index.js';
import { onboardingSteps } from '../steps.js';
import '../../../services/workflows/bindStoreActions';

// The shell's flow is under test: each step is its testid and its outgoing calls.
vi.mock('../Splash', () => ({ Splash: ({ onContinue }) => <button data-testid="splash-continue" onClick={onContinue}>splash</button> }));
vi.mock('../StorageStep', () => ({ StorageStep: ({ onContinue }) => <button data-testid="storage-continue" onClick={onContinue}>storage</button> }));
vi.mock('../AccountStep', () => ({
  AccountStep: ({ onAdded, onSkip }) => (
    <>
      <button data-testid="account-added" onClick={onAdded}>added</button>
      <button data-testid="account-later" onClick={onSkip}>later</button>
    </>
  ),
}));

const { Onboarding } = await import('../../Onboarding');

const state = () => useSettingsStore.getState();
const shown = () => document.querySelector('.onboarding-page')?.dataset.testid;
const progress = () => screen.queryByRole('progressbar');

function start({ accounts = [] } = {}) {
  useMailStore.setState({ accounts });
  const onComplete = vi.fn();
  render(<Onboarding onComplete={onComplete} />);
  return onComplete;
}

beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState({ ...useSettingsStore.getInitialState(), onboardingComplete: false }, true);
  await setLocale('en');
});
afterEach(() => { cleanup(); useMailStore.setState({ accounts: [] }); });

describe('the first-run steps', () => {
  it('are the splash, where the mail lives and the first account', () => {
    expect(onboardingSteps(0)).toEqual(['splash', 'storage', 'account']);
  });

  // The phone keeps its mail in the app: it has no mail or backup folder to pick, and its Download
  // mode is the desktop's.
  it('leave out where the mail lives on the phone', () => {
    vi.stubEnv('ARIA_PHONE', 'true');
    expect(onboardingSteps(0)).toEqual(['splash', 'account']);
    vi.unstubAllEnvs();
  });

  it('are the splash alone on a replay with accounts', () => {
    expect(onboardingSteps(2)).toEqual(['splash']);
  });
});

describe('a first run', () => {
  it('counts three steps in the progress bar', () => {
    start();
    expect(progress().getAttribute('aria-valuemax')).toBe('3');
    expect(progress().children).toHaveLength(3);
  });

  it('finishes with the arrival animation once the first account is added', () => {
    const onComplete = start();
    fireEvent.click(screen.getByTestId('splash-continue'));
    expect(shown()).toBe('onboarding-storage');
    fireEvent.click(screen.getByTestId('storage-continue'));
    expect(shown()).toBe('onboarding-account');
    fireEvent.click(screen.getByTestId('account-added'));
    expect(state().onboardingComplete).toBe(true);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onComplete.mock.calls[0][0]?.arrival).not.toBe(false);
  });

  // "I'll do this later" is a way out, not a pause: the tour is done (no
  // resume prompt for it) and there is no mail to celebrate.
  it('finishes without the animation when the account is left for later', () => {
    const onComplete = start();
    fireEvent.click(screen.getByTestId('splash-continue'));
    fireEvent.click(screen.getByTestId('storage-continue'));
    fireEvent.click(screen.getByTestId('account-later'));
    expect(state().onboardingComplete).toBe(true);
    expect(state().onboardingSkippedAt).toBe(null);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onComplete.mock.calls[0][0]).toMatchObject({ arrival: false });
  });

  // The account step's own "I'll do this later" already finishes.
  it('offers no Skip tour on the last step', () => {
    start();
    fireEvent.click(screen.getByTestId('splash-continue'));
    expect(screen.getByTestId('onboarding-skip')).toBeTruthy();
    fireEvent.click(screen.getByTestId('storage-continue'));
    expect(screen.queryByTestId('onboarding-skip')).toBeNull();
  });
});

describe('Replay tour with accounts', () => {
  it('is one screen with no progress bar, and Continue finishes without the animation', () => {
    const onComplete = start({ accounts: [{ id: 'a1', email: 'a@example.com' }] });
    expect(shown()).toBe('onboarding-splash');
    expect(progress()).toBeNull();
    fireEvent.click(screen.getByTestId('splash-continue'));
    expect(state().onboardingComplete).toBe(true);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onComplete.mock.calls[0][0]).toMatchObject({ arrival: false });
  });
});
