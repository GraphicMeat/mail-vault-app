// Only the test HTML imports this module. Exercise the real phone adapters and stores.
import { installMockEngine } from '../../src/mobile/__tests__/fixtures/mockEngine.js';

installMockEngine({ theme: 'system', palette: 'indigo' });
const invoke = window.__TAURI__.core.invoke;
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  // As the phone shell: it has no shell plugin.
  invoke: async (command, args) => {
    if (command.startsWith('plugin:shell|')) throw new Error('plugin shell not found');
    if (command === 'mobile_open_url') (window.openedUrls ||= []).push(args.url);
  },
  transformCallback: () => 1, unregisterCallback() {},
};
window.__TAURI__.core.invoke = async (command, args) => {
  const reply = await invoke(command, args);
  if (command !== 'daemon_rpc') return reply;
  switch (args.method) {
    case 'mobile.settings.get': return { ...reply, language: 'en', onboardingComplete: true };
    case 'mobile.prefs.get': return {
      ...reply, confirmBeforeDelete: true, afterDeleteSelect: 'next', sidebarFooter: true, sidebarHidden: { scheduled: true, insights: true, notes: true, contacts: true },
      accountGroups: { list: [{ name: 'Work' }, { name: 'Personal', collapsed: true }],
        members: { a1: 'Work', a3: 'Personal' } },
    };
    case 'mobile.views.counts': return { counts: { v1: 1 }, unread: { v1: 1 } };
    case 'mobile.views.evaluate':
      if (args.params.viewId === 'v1') return { available: true, total: 1, cursor: null,
        rows: [{ ...reply.rows[0], accountId: 'a3', folder: 'Archive', subject: 'Archived invoice' }] };
      break;
    case 'mobile.messages.page':
      for (const row of reply.rows) row.subject = args.params.accountId + ' ' + row.subject;
      break;
    // An address typed in a letter asks for contacts.
    case 'mobile.people.contacts.search': return [];
    case 'mobile.message.body':
      window.lastBodyRequest = args.params;
      reply.html += '<p><a href="https://example.com/page">Open the page</a></p>';
      break;
  }
  return reply;
};
window.loadSettingsStore = () => import('../../src/stores/settingsStore');
window.loadFolderOpsStore = () => import('../../src/stores/folderOpsStore');
void import('../../src/preview/phone.js');
