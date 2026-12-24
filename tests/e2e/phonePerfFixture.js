// Only phone-perf.mjs builds this in: the phone fixture with a longer inbox, paged. Not the
// gate's 10,000: that scroll takes three minutes.
import { installMockEngine } from '../../src/mobile/__tests__/fixtures/mockEngine.js';

const TOTAL = 500;
installMockEngine();
const invoke = window.__TAURI__.core.invoke;
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  invoke: async () => {}, transformCallback: () => 1, unregisterCallback() {},
};
window.logged = [];
window.__TAURI__.core.invoke = async (command, args) => {
  if (command === 'mobile_log') return void window.logged.push(args.line);
  if (command === 'daemon_rpc' && args.method === 'mobile.perf.report') return void (window.perfReport = args.params);
  const reply = await invoke(command, args);
  // As the seeded engine: one mailbox, and nobody has finished the first-run tour.
  if (args?.method === 'mobile.settings.get') return { ...reply, language: 'en', onboardingComplete: false };
  if (args?.method === 'mobile.messages.page') {
    const { accountId, folder, cursor, limit } = args.params;
    const from = Number(cursor) || 0;
    const total = accountId === 'a1' && folder === 'INBOX' ? TOTAL : 0;
    const rows = Array.from({ length: Math.max(0, Math.min(limit, total - from)) }, (_, i) => {
      const n = from + i;
      return { ...reply.rows[n % reply.rows.length], accountId, folder, uid: TOTAL - n, subject: `Message ${n}`,
        dateMs: 1_793_836_800_000 - n * 600_000, threadCount: 1, threadUids: [TOTAL - n] };
    });
    return { ...reply, rows, total, nextCursor: from + rows.length < total ? String(from + rows.length) : null };
  }
  return reply;
};
void import('../../src/preview/phone.js');
