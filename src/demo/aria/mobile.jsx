import '../../ui/aria/review.css';
import '../../ui/aria/screens.css';
import '../../ui/aria/mail-grid.css';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine.js';
import { accounts, freshInstall } from './workspaceProfile.js';
import './mobile.css';

document.documentElement.dataset.controls = 'aria';
installMockEngine({
  theme: localStorage.getItem('mailvault-launch-mobile') || 'system',
  palette: 'blue',
});
const invoke = window.__TAURI__.core.invoke;
let phoneAccounts = accounts.map(({ id, email, name }) => ({
  id,
  email,
  displayName: name,
  color: freshInstall.accountColors[id],
  kind: 'imap',
}));
const groups = {
  list: freshInstall.accountGroupList.map((name) => ({ name })),
  members: freshInstall.accountGroups,
};
window.__TAURI__.core.invoke = async (command, args) => {
  const result = await invoke(command, args);
  if (command !== 'daemon_rpc') return result;
  if (args.method === 'mobile.accountSettings.set') {
    const { accountId, values } = args.params;
    phoneAccounts = phoneAccounts.map((a) => (a.id === accountId ? { ...a, ...values } : a));
  }
  if (
    args.method === 'mobile.accountSettings.get' ||
    args.method === 'mobile.accountSettings.set'
  ) {
    const account = phoneAccounts.find((a) => a.id === args.params.accountId);
    if (account)
      return {
        ...result,
        displayName: account.displayName,
        color: account.color,
        hidden: !!account.hidden,
      };
  }
  if (args.method === 'mobile.accounts.list') return { accounts: phoneAccounts };
  if (args.method === 'mobile.messages.page' && !args.params?.accountId) {
    result.rows.forEach((row, i) => {
      row.accountId = accounts[i % accounts.length].id;
    });
  }
  return result;
};
invoke('daemon_rpc', {
  method: 'mobile.prefs.set',
  params: {
    accountGroups: groups,
    listPreviewLines: 2,
    listDensity: 'comfortable',
    emailListStyle: 'compact',
  },
}).then(() => import('../../mobile/main.jsx'));
