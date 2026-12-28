import { useSettingsStore, hasPremiumAccess } from '../stores/settingsStore';

/**
 * Whether backup to another drive is held behind Premium right now. Without
 * Premium the daemon writes nothing to the drive, so the UI shows the drive as
 * locked or paused instead of offering a picker that does nothing.
 */
export function useDrivePremiumLocked() {
  const billingProfile = useSettingsStore(s => s.billingProfile);
  // A share grant unlocks Premium too: re-render when it changes.
  useSettingsStore(s => s.shareGrant);
  return !hasPremiumAccess(billingProfile);
}
