import { useMailStore } from '../stores/mailStore';

/// The address of the account a run backs up. Looked up as it is shown: a
/// window that reloads during a run hears of the run before its accounts load.
export function useBackupEmail(activeBackup) {
  const email = useMailStore(s => s.accounts?.find(a => a.id === activeBackup?.accountId)?.email);
  return email || activeBackup?.accountEmail || '';
}
