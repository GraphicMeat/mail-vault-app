import * as api from './api';
import { graphMessageToEmail } from './graphConfig';

const PROTECTED = /^\s*(application\/(x-)?pkcs7-mime|multipart\/(encrypted|signed))/i;

/**
 * Whether Graph's own answer cannot stand for the message: encrypted or signed mail. Its headers
 * say so; the Sent folder has none, and there an empty body with an attachment does.
 */
export function isProtectedGraphMessage(message) {
  const type = message?.internetMessageHeaders?.find(h => h.name?.toLowerCase() === 'content-type')?.value;
  if (type) return PROTECTED.test(type);
  return !!message?.hasAttachments && !message?.body?.content?.trim();
}

/**
 * A Graph message as the reader shows it. A protected one is opened and checked by the daemon,
 * from the message's own bytes; when that fails, Graph's answer is still better than nothing.
 */
export async function readGraphMessage(account, graphId, mailbox, uid, intent = 'open') {
  const message = await api.graphGetMessage(account, graphId);
  const email = graphMessageToEmail(message, uid);
  if (!isProtectedGraphMessage(message)) return email;
  try {
    const opened = await api.graphCacheMime(account, graphId, mailbox, uid, intent);
    if (!opened) return email;
    const { text, html, attachments, hasAttachments, pgp, smime } = opened;
    return { ...email, text, html, attachments, hasAttachments, ...(pgp && { pgp }), ...(smime && { smime }) };
  } catch (e) {
    console.warn('[graph] protected message not opened:', e);
    return email;
  }
}
