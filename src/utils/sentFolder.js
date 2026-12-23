import { mailboxLabel } from './imapUtf7';

// Resolve the Sent mailbox path from a mailbox tree.
// Priority: explicit account override → IMAP SPECIAL-USE `\Sent` → localized
// name fallback for servers that do not advertise SPECIAL-USE.
const SENT_NAME_RE = /^(sent|sent items|sent mail|sent messages|outbox|gesendet|gesendete elemente|gesendete objekte|envoy[eé]s|messages envoy[eé]s|enviados|elementos enviados|correo enviado|inviati|posta inviata|verzonden|verzonden items|skickat|skickade objekt|sendt|sendte elementer|l[äa]hetetyt|wyslane|wys[lł]ane|отправленные|已发送|已寄出|送信済み|보낸 편지함)$/i;

/**
 * Does this mailbox PATH name an outgoing folder?
 *
 * By name, not by the account's resolved Sent path: a unified view mixes
 * accounts whose Sent folders are `Sent`, `[Gmail]/Sent Mail` and `INBOX.Sent`,
 * and one `getSentMailboxPath()` (the active account's) cannot answer for them.
 * Only the LAST segment counts, under either delimiter — `Sentinel` is not Sent.
 */
export function isOutgoingMailboxName(path) {
  if (!path) return false;
  const leaf = String(path).split(/[/.]/).pop().trim();
  return SENT_NAME_RE.test(leaf);
}

// Drafts, as servers and the app's languages name it (own-mail words of src-core/src/imap/mod.rs).
const DRAFTS_NAME_RE = /^(drafts?|entw[üu]rfe|brouillons|borradores|bozze|rascunhos|concepten|下書き|임시 보관함|草稿|草稿箱)$/i;

/** The folder's role when the account's list knows it, else its name. */
function holdsOwnMail(path, state) {
  if (isOutgoingMailboxName(path)) return true;
  const box = (state?.mailboxes || []).find(m => m.path === path);
  if (/^\\(sent|drafts)$/i.test(box?.specialUse || '')) return true;
  return !!path && DRAFTS_NAME_RE.test(mailboxLabel(String(path).split(/[/.]/).pop().trim()));
}

/**
 * Does this list row show mail of yours, sent or still a draft?
 *
 * Three sources, because no single one covers every view: the flag the
 * INBOX+Sent merge stamps on the copies it threads in, the row's own folder
 * (the unified views stamp it), and — for the paths that stamp neither — the
 * folder the list is currently showing. `state` is the mail store's state.
 */
export function isOutgoingRow(email, state) {
  if (!email) return false;
  if (email._fromSentFolder === true) return true;
  return holdsOwnMail(email._mailbox || state?.activeMailbox, state);
}

function _pathExists(mailboxes, path) {
  for (const box of mailboxes || []) {
    if (box.path === path) return true;
    if (box.children?.length && _pathExists(box.children, path)) return true;
  }
  return false;
}

export function findSentMailboxPath(mailboxes, override = null) {
  if (!mailboxes || !mailboxes.length) return null;
  if (override && _pathExists(mailboxes, override)) return override;
  const bySpecial = (boxes) => {
    for (const box of boxes || []) {
      if (box.specialUse === '\\Sent') return box.path;
      const hit = bySpecial(box.children);
      if (hit) return hit;
    }
    return null;
  };
  const byName = (boxes) => {
    for (const box of boxes || []) {
      const name = (box.name || '').trim();
      if (SENT_NAME_RE.test(name)) return box.path;
      const hit = byName(box.children);
      if (hit) return hit;
    }
    return null;
  };
  return bySpecial(mailboxes) || byName(mailboxes);
}

/**
 * Any account's Sent path, not just the active one's.
 *
 * The active account answers from the live folder list in the store, exactly as
 * `getSentMailboxPath()` always has. Every other account answers from ITS OWN
 * folder list (`cachedMailboxes`), because Sent paths differ by server: a Gmail
 * account's `[Gmail]/Sent Mail` is not a Dovecot account's `INBOX.Sent`.
 */
export function sentMailboxPathFor(state, accountId, cachedMailboxes) {
  const account = (state?.accounts || []).find(a => a.id === accountId);
  const boxes = accountId === state?.activeAccountId ? state.mailboxes : cachedMailboxes;
  return findSentMailboxPath(boxes, account?.sentFolderOverride || null);
}

/**
 * Does the list on screen thread your Sent mail in with what you received?
 *
 * An account's INBOX does, and so does All inboxes showing INBOX: it is every
 * account's INBOX at once. The unified Sent and Drafts views do not: they ARE
 * the outgoing mail, and merging Sent into them would show it twice.
 */
export function mergesSentIntoThreads(state) {
  if (state?.activeMailbox === 'INBOX') return true;
  return state?.activeMailbox === 'UNIFIED' && (state.unifiedFolder || 'INBOX') === 'INBOX';
}

/**
 * Resolve the Sent path once the real folder list is known.
 *
 * On a cold profile `mailboxes` starts as the INBOX placeholder and the server
 * list lands a beat later. Callers that read the path once at boot got null and
 * never looked again, so Sent never merged into the INBOX threads for the whole
 * session. Resolves with the path, or null once the folder list has arrived
 * without a Sent folder (or on timeout).
 *
 * `store` is the zustand mail store (getState + subscribe).
 */
export function waitForSentMailboxPath(store, timeoutMs = 20000) {
  const read = () => {
    const state = store.getState();
    const path = state.getSentMailboxPath();
    if (path) return { done: true, path };
    // Folder list already fetched and it has no Sent folder — don't wait.
    return state.mailboxesFetchedAt ? { done: true, path: null } : { done: false };
  };

  const now = read();
  if (now.done) return Promise.resolve(now.path);

  return new Promise((resolve) => {
    let unsub = null;
    const finish = (path) => {
      clearTimeout(timer);
      unsub?.();
      resolve(path);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    unsub = store.subscribe(() => {
      const next = read();
      if (next.done) finish(next.path);
    });
  });
}
