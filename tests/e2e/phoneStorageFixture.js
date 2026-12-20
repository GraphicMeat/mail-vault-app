// The existing phone fixture boots the production entry asynchronously.
// Only this test extends the Tauri RPC boundary with mutable engine values.
import './phoneFixture.js';
const invoke = window.__TAURI__.core.invoke;
const removed = new Set();
const windows = {};
const prefs = {
  mobileLessonState: JSON.stringify({ enabled: true, completed: [], skipDay: null }),
  mailChime: 'Glass',
  listPreviewLines: 1,
  fetchMode: 'keepRecent',
  searchIndexBodies: true,
  searchIndexAttachments: true,
  searchIndexImageText: true,
  searchMailboxConcurrency: 3,
};
const trace = (window.storageTrace = {
  prefs,
  windows,
  settingsRequests: 0,
  // This device preference must survive a new WebView in the same profile.
  notificationPreview: sessionStorage.getItem('lock-screen-preview') !== 'false',
  cleared: false,
  removed: [],
  rebuilt: 0,
  background: true,
});
window.__TAURI__.core.invoke = async (command, args) => {
  if (command === 'mobile_default_mail_settings') {
    trace.settingsRequests++;
    if (trace.settingsRequests === 1) throw new Error('Unavailable');
    return;
  }
  if (command !== 'daemon_rpc') return invoke(command, args);
  const { method, params = {} } = args;
  switch (method) {
    case 'mobile.offline.clear':
      trace.cleared = true;
      return { cleared: true };
    case 'mobile.offline.set':
      windows[params.accountId] = params.window;
      return { accountId: params.accountId, window: params.window, effectiveWindow: params.window };
    case 'mobile.offline.downloadNow':
      trace.cleared = false;
      return { queued: true };
    case 'mobile.search.rebuild':
      trace.rebuilt++;
      return { ok: true };
    case 'mobile.accounts.remove':
      removed.add(params.accountId);
      trace.removed = Array.from(removed);
      return { removed: true };
  }
  const reply = await invoke(command, args);
  switch (method) {
    case 'mobile.settings.get':
      return { ...reply, notifications: 'on', notificationPreview: trace.notificationPreview };
    case 'mobile.prefs.set':
      Object.assign(prefs, params);
      return { ...reply, ...prefs };
    case 'mobile.prefs.get':
      return { ...reply, ...prefs };
    case 'mobile.settings.set':
      if (typeof params.notificationPreview === 'boolean') {
        trace.notificationPreview = params.notificationPreview;
        sessionStorage.setItem('lock-screen-preview', String(trace.notificationPreview));
      }
      trace.background = reply.backgroundDownload;
      break;
    case 'mobile.search.status':
      return { ...reply, imageTextSupported: true };
    case 'mobile.accounts.list':
      return { accounts: reply.accounts.filter((a) => !removed.has(a.id)) };
    case 'mobile.offline.get':
      return {
        ...reply,
        cleared: trace.cleared,
        accounts: reply.accounts
          .filter((a) => !removed.has(a.accountId))
          .map((a) => {
            const window = windows[a.accountId] || a.window;
            return {
              ...a,
              window,
              effectiveWindow: window,
              processed: trace.cleared ? 0 : a.offline,
              offline: trace.cleared || ['indexOnly', 'onDemand'].includes(prefs.fetchMode) ? 0 : a.offline,
            };
          }),
      };
  }
  return reply;
};
