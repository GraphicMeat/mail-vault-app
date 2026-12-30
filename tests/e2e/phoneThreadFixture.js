// Only phone-thread.mjs builds this in: the phone fixture with one long conversation, whose every
// reply quotes what came before it, over an inbox of single messages.
import { installMockEngine } from '../../src/mobile/__tests__/fixtures/mockEngine.js';

const REPLIES = 150;
const TOTAL = 400;
installMockEngine();
const invoke = window.__TAURI__.core.invoke;
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  invoke: async () => {}, transformCallback: () => 1, unregisterCallback() {},
};
const words = 'The numbers are up eleven percent on last quarter and the team would like to walk you through them on Thursday. '.repeat(6);
const letter = (depth) => `<div dir="ltr" style="font-family:Arial;color:#222"><p>Reply ${depth}.</p><p>${words}</p><p>${words}</p><p>${words}</p><p>${words}</p><table><tr><td style="background:#fff"><a href="https://example.test/${depth}">Report ${depth}</a></td></tr></table></div>`
  + (depth > 0 && depth % 40 ? `<div class="gmail_quote"><div>On Thursday, Ann wrote:</div><blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${letter(depth - 1)}</blockquote></div>` : '');
const uidOf = (n) => TOTAL - n;
const SINGLES = 8; // above the conversation, in reach of a tap
const inThread = (n) => n >= SINGLES && n < SINGLES + REPLIES;
window.asked = [];
window.answered = 0;
let sample = [];
window.__TAURI__.core.invoke = async (command, args) => {
  const method = args?.method;
  const p = args?.params;
  if (method === 'mobile.message.body') {
    window.asked.push(p.uid);
    await new Promise(r => setTimeout(r, 30));
    window.answered += 1;
    const n = TOTAL - p.uid;
    return { html: inThread(n) ? letter(REPLIES - 1 - (n - SINGLES)) : `<p>Single message ${n}</p>`, text: `Reply ${n}. ${words}`, attachments: [], remoteImages: 0, trackers: 0, gone: false };
  }
  if (method === 'body.scan') return { html: p.html, trackers: [], alerts: [], count: 0, https: 0, remote: 0, summary: null, maxAlertLevel: null };
  const reply = await invoke(command, args);
  if (method === 'mobile.settings.get') return { ...reply, language: 'en', onboardingComplete: true };
  const row = (n, accountId, folder) => ({ ...sample[n % sample.length], accountId, folder, uid: uidOf(n), subject: inThread(n) ? 'Re: Long talk' : `Message ${n}`,
    messageId: `<m${uidOf(n)}@x.test>`, references: inThread(n) ? ['<root@x.test>'] : [],
    dateMs: 1_793_836_800_000 - n * 600_000, threadCount: 1, threadUids: [uidOf(n)] });
  // What the engine has of the open conversation beyond the page the list read.
  if (method === 'mobile.messages.thread') return { rows: inThread(TOTAL - p.uid) ? Array.from({ length: REPLIES }, (_, i) => row(SINGLES + i, p.accountId, p.folder)) : [] };
  if (method === 'mobile.messages.page') {
    if (reply.rows.length) sample = reply.rows;
    const { accountId, folder, cursor, limit } = p;
    const from = Number(cursor) || 0;
    const total = accountId === 'a1' && folder === 'INBOX' ? TOTAL : 0;
    const rows = Array.from({ length: Math.max(0, Math.min(limit, total - from)) }, (_, i) => row(from + i, accountId, folder));
    return { ...reply, rows, total, nextCursor: from + rows.length < total ? String(from + rows.length) : null };
  }
  return reply;
};
void import('../../src/preview/phone.js');
