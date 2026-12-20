import { FETCH_MODES, useSettingsStore } from '../../stores/settingsStore';
import { useMailStore } from '../../stores/mailStore';
import { flushSafeStorage } from '../../stores/safeStorage';

// The phone Storage page's store adapter (ui/mail/MobileStorage.jsx takes it as `prefs`).
export function useMobileStoragePrefs() {
  const values = {
    fetchMode: useSettingsStore((s) => s.fetchMode),
    searchIndexBodies: useSettingsStore((s) => s.searchIndexBodies),
    searchIndexAttachments: useSettingsStore((s) => s.searchIndexAttachments),
    searchIndexImageText: useSettingsStore((s) => s.searchIndexImageText),
    searchMailboxConcurrency: useSettingsStore((s) => s.searchMailboxConcurrency),
  };
  return {
    values,
    fetchModes: FETCH_MODES,
    get: (key) => useSettingsStore.getState()[key],
    set: (patch) => useSettingsStore.setState(patch),
    flush: flushSafeStorage,
    removeAccount: (id) => useMailStore.getState().removeAccount(id),
    closeEmail: () => useMailStore.getState().closeEmail(),
  };
}
