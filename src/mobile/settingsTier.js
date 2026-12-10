// The phone's Settings tier (engine `settingsAdvanced`, settings.rs; desktop's of the same name):
// Regular, the default for a new install, or Advanced, every page. Settings.jsx draws the first
// screen from it; a store from before the setting opens Advanced, as it was.
import { useMobileStore } from './store.js';
import { navEntries, REGULAR_PHONE_PAGES } from '../components/settings/settingsManifest';

/** `[advanced, setAdvanced(on)]`: the tier, and its switch (written to the engine). */
export function useSettingsAdvanced() {
  const advanced = useMobileStore((s) => s.prefs.settingsAdvanced === true);
  const setAdvanced = (on) => useMobileStore.getState().setPrefs({ settingsAdvanced: on });
  return [advanced, setAdvanced];
}

/**
 * Regular's first screen (settingsManifest REGULAR_PHONE_PAGES): General's Appearance, Mail and
 * Accounts, then Premium (Billing, under the name the phone sells it by) and Help.
 */
export function regularPhoneGroups() {
  const label = { 'mail-preferences': 'settings.mode.mail', billing: 'common.premium' };
  const entries = (ids) => navEntries(ids).map((tab) => (label[tab.id] ? { ...tab, labelKey: label[tab.id] } : tab));
  return [
    { labelKey: 'settings.navigation.general', tabs: entries(REGULAR_PHONE_PAGES.slice(0, 3)) },
    { tabs: entries(REGULAR_PHONE_PAGES.slice(3)) },
  ];
}
