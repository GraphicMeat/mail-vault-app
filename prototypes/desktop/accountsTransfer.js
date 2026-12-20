import { useSettingsStore } from '../../src/stores/settingsStore';

// Retain only sample IDs and a small set of non-sensitive display preferences
// in this tab. The selected records come from the original fictional fixtures.
const key = 'mv-review-transfer';
export function storeDemoTransfer(ids, include) {
  const { accountColors, accountGroups } = useSettingsStore.getState();
  sessionStorage.setItem(
    key,
    JSON.stringify({ ids, appSettings: include ? { accountColors, accountGroups } : null }),
  );
}
export function readDemoTransfer(password) {
  if (password !== 'demo-transfer') throw new Error('E_TRANSFER_DECRYPT');
  return (
    JSON.parse(sessionStorage.getItem(key)) || {
      ids: window.__MAILVAULT_DEMO__.backend.accounts.map((a) => a.id),
    }
  );
}
export function planDemoImport({ ids }, accounts) {
  const rows = window.__MAILVAULT_DEMO__.backend.accounts
    .filter((a) => ids.includes(a.id))
    .map((a) => ({
      fileId: a.id,
      email: a.email,
      alreadyAdded: accounts.some((x) => x.id === a.id),
    }));
  return { rows };
}
export async function applyDemoImport({ appSettings }, { selectedIds, applyAppSettings }) {
  const demo = window.__MAILVAULT_DEMO__;
  const entries = demo.backend.accounts.filter((a) => selectedIds.includes(a.id));
  if (entries.length) await demo.backend.invoke('accounts.put', { entries, ifAbsent: true });
  if (applyAppSettings && appSettings) useSettingsStore.setState(appSettings);
  await demo.flush();
  return {};
}
