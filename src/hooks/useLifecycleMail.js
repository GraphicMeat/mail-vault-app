import { useEffect } from 'react';
import { useMailStore } from '../stores/mailStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useLifecycleStore } from '../stores/lifecycleStore';

/** A window focus asks the daemon again only when the last answer is older than this. */
export const FOCUS_GAP_MS = 10 * 60 * 1000;

/**
 * Keeps the lifecycle messages current: asks the daemon when the app starts,
 * when billing, the billing sign-in, onboarding, the on/off switch or the tips
 * (on, started, done) change (those decide the messages), and when the window
 * regains focus (the phone app: comes back to the screen) after a while. Opening a real
 * email closes an open message, so the reader never shows both.
 */
export function useLifecycleMail() {
  const billingProfile = useSettingsStore((s) => s.billingProfile);
  const signedIn = useSettingsStore((s) => !!s.billingEmail);
  const enabled = useSettingsStore((s) => s.lifecycleMessages);
  const onboardingComplete = useSettingsStore((s) => s.onboardingComplete);
  const tipMessages = useSettingsStore((s) => s.tipMessages);
  const tipsStartedAt = useSettingsStore((s) => s.tipsStartedAt);
  const tipsDone = useSettingsStore((s) => s.tipsDone);
  const selectedEmailId = useMailStore((s) => s.selectedEmailId);

  useEffect(() => { useLifecycleStore.getState().sync(); },
    [billingProfile, signedIn, enabled, onboardingComplete, tipMessages, tipsStartedAt, tipsDone]);

  useEffect(() => {
    const onFocus = () => {
      if (document.hidden) return;
      const { lastSyncAt, sync } = useLifecycleStore.getState();
      if (Date.now() - lastSyncAt >= FOCUS_GAP_MS) sync();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);

  useEffect(() => {
    if (selectedEmailId) useLifecycleStore.getState().close();
  }, [selectedEmailId]);
}
