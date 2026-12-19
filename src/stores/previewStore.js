// Preview lines for list rows that came without one (no index snippet, no vault snippet). Rows
// on screen mount, so only visible rows ask: their asks gather for a moment and go to the daemon
// as one `body.previews` call, which reads the index, the local copy, or the server's text part.
// Each message is asked for once per session, found or not.
import { create } from 'zustand';
import { daemonCall } from '../services/daemonClient';

export const previewKey = (accountId, mailbox, uid) => `${accountId}\u0000${mailbox}\u0000${uid}`;

export const usePreviewStore = create(() => ({ texts: {} }));

const asked = new Set();
const queue = [];
let timer = null;

async function flush() {
  // One call at a time, at most 60 rows each (the daemon's limit): a fast scroll's backlog goes
  // in turns, never several server reads at once.
  const items = queue.splice(0, 60);
  try {
    const reply = await daemonCall('body.previews', { items });
    const found = {};
    for (const p of reply?.previews || []) if (p?.text) found[previewKey(p.accountId, p.mailbox, p.uid)] = p.text;
    if (Object.keys(found).length) usePreviewStore.setState((s) => ({ texts: { ...s.texts, ...found } }));
  } catch {
    // Not answered (daemon starting, offline): those rows may ask again when they next show.
    for (const i of items) asked.delete(previewKey(i.accountId, i.mailbox, i.uid));
  }
  timer = queue.length ? setTimeout(flush, 0) : null;
}

export function requestPreview(accountId, mailbox, uid, messageId) {
  if (!accountId || !mailbox || uid == null) return;
  const key = previewKey(accountId, mailbox, uid);
  if (asked.has(key)) return;
  asked.add(key);
  // The Message-ID lets the daemon prove a local copy is this message, not an older one on a reused uid.
  queue.push(messageId ? { accountId, mailbox, uid, messageId } : { accountId, mailbox, uid });
  timer ??= setTimeout(flush, 30);
}
