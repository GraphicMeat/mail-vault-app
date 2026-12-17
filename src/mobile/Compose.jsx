// The compose screen: a full-screen layer for a new message, a reply, a reply to all or a forward.
// Plain text only. From is the account. Recipients are chips (RecipientField.jsx); Send stays off
// until there is a To and every address reads (the engine refuses Bcc only, so the screen does
// too). A reply or forward is prefilled by `mobile.compose.prepare` from mobile.db: fields the
// user already touched are never overwritten by a late answer. The quote goes under the body as
// plain text (`quoteText`; the HTML `quote` is not used). A forward's attachments not yet
// downloaded (`pending`) are fetched through the attachment jobs, then prepare is asked again;
// one that fails, or shows no progress for STALL_MS, is marked failed and left out with a note;
// a part still downloading can be removed (its job is cancelled). `draftId` reopens a saved draft
// (`mobile.drafts.get`): the fields stay read-only until it is loaded, and only then does
// autosave run, under that draft's id. A draft that cannot be loaded is never saved or deleted
// from here: the screen says so and Back just closes. A draft keeps the mode it was started as
// (its title).
//
// Drafts are local (`mobile.drafts.*`): saved 1.5 s after the last edit, when the app goes to the
// background and when the user leaves with "Save draft"; a draft emptied and left is deleted.
// Back with content asks: Save draft, Discard or Keep editing. Send first stops autosave and waits
// for a save in flight, so no late save can bring back the draft the send deletes; a refused send
// (TOO_LARGE, ATTACHMENT_MISSING, INVALID) stays on the screen with its reason and autosave runs
// again. A queued send leaves at once: the outbox (store `outbox`) takes it from there.
//
// Layout: the top bar holds Back, the title and Send, nothing else. The tools live in a toolbar
// that is the screen's footer, so it sits right above the keyboard while it is up: Attach, Later
// (send later), Templates (when there are any), AI (when it is on) and Follow up (when offered),
// each a 44 pt button with its icon and a caption under it. From, To (its Cc/Bcc toggle at the end of the line), Cc, Bcc and Subject are 48 pt
// lines with a hairline under each; the body follows.
//
// Send later (plan 4 Task 8): the clock in the toolbar opens the time sheet (SendLater.jsx); the
// chosen time goes with the send as `sendAtMs` and the message waits in the outbox's Scheduled
// section. A time past 5 minutes without Premium opens the paywall instead; the engine's refusal
// (PREMIUM_REQUIRED, SCHEDULE_TOO_FAR) is shown in place like any other.
//
// Follow-up reminder (plan 4 Task 9): the labelled Follow up button opens a sheet (compose/FollowUp.jsx)
// that says what it does and offers Off, 1 day, 3 days and 1 week; a set reminder shows as a chip
// above the toolbar with a cross that clears it, and the button reads active. The choice goes with
// the send as `remindAfterDays`; the engine records the reminder once the message went out. A choice
// without Premium opens the paywall instead and stays off. Not offered on a Graph account (desktop
// parity). The engine's refusal (PREMIUM_REQUIRED) is shown in place.
//
// From: a chip (avatar, address, chevron) opens a sheet of every account with its aliases indented
// (compose/FromSheet.jsx), the open address checked. An account's addresses are its login first,
// then its aliases and `sendAs` (`identitiesOf`), starting at its `sendAs`, else the login; the pick
// goes with the send and the draft as `from`, and the engine checks it is the account's. Picking
// another account re-homes the compose: the account the send and the draft belong to (the same
// draft id moves with it), the signature swaps for the new account's (compose/fromChoices.js), and
// the typed text, recipients and attachments stay. One address on one account shows as plain text.
// The chip takes the line's remaining width and never more: a long address is cut short, it never
// widens the form.
//
// Templates (Settings > Mail preferences, pref `templates`): the Templates tool lists them; one
// picked goes in where the caret last was, else at the top of the body.
//
// AI (Settings > AI on): the AI tool offers desktop's compose actions: Shorten and Tone
// over what the user wrote (the body above the quote), and, answering a message, Draft reply,
// Action items and Summarize over it. Each is reviewed first (AiActions.jsx). A rewrite or a
// drafted reply takes the place of what the user wrote; action items and a summary go on top.
// `starter` (a quick reply or summary from the viewer) opens the body.
//
// Attachment reminder (pref `attachmentReminder`, on unless turned off): Send and Send later first
// ask when what the user wrote (the subject of a new message, the body above the quote) mentions
// an attachment and none is attached or downloading (desktop's word list, utils/missingAttachment.js):
// Send anyway, Attach file or Cancel.
//
// Keyboard: the screen is laid on the visible part of the screen above the keyboard and only its
// fields scroll (keyboardViewport.js); targets are 44 pt.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useKeyboardViewport } from './keyboardViewport.js';
import { displayText } from '../utils/bidiText.js';
import { daemonCall, pickFiles } from './transport.js';
import { ensureAttachmentEvents, watchJob } from './attachmentJobs.js';
import { applyMark, defaultFrom, fieldsOf, identitiesOf, initialText, insertTemplate, isEmpty, isValidEntry, sendError, splitList } from './compose.js';
import { missingAttachment } from '../utils/missingAttachment.js';
import { signatureFor, withSignature } from './prefs.js';
import { signatureHtmlFor } from './signatureHtml.js';
import RecipientField, { commitText } from './RecipientField.jsx';
import Sheet from './Sheet.jsx';
import ContactsSheet from './ContactsSheet.jsx';
import SendLater from './SendLater.jsx';
import { openPaywall, usePremium } from './premium.js';
import FromChip from './compose/FromChip.jsx';
import FromSheet from './compose/FromSheet.jsx';
import { FollowUpChip, FollowUpSheet } from './compose/FollowUp.jsx';
import ToolButton from './compose/ToolButton.jsx';
import { swapSignature } from './compose/fromChoices.js';
import { formatFullDate, formatSize } from './format.js';
import { useBackLayer } from './backStack.js';
import { useMobileStore } from './store.js';
import { haptic } from './haptics.js';
import { useT } from './i18n.js';
import { useAiAction } from './AiActions.jsx';
import { Button } from '../components/ui/Button.jsx';
import { Bold, Italic, Link2, List, ListOrdered } from 'lucide-react';
import { AiIcon, BackButton, BellIcon, ClockIcon, CloseIcon, PaperclipIcon, TemplateIcon } from './icons.jsx';

/** Quiet time after the last edit before the draft is saved. */
export const AUTOSAVE_MS = 1500;
/** A forwarded part with no progress for this long is given up on. */
export const STALL_MS = 60_000;

const TITLE_KEYS = Object.freeze({
  new: 'mobile.compose.newTitle',
  reply: 'emailActionBar.reply',
  replyAll: 'emailActionBar.replyAll',
  forward: 'emailActionBar.forward',
});

/** Waits for one attachment job: true once it is in the cache, false when it failed or stalled. */
function fetchPart(accountId, folder, uid, section, cancels) {
  return daemonCall('mobile.attachment.fetch', { accountId, folder, uid, section }).then(
    (reply) => new Promise((resolve) => {
      const jobId = reply?.jobId;
      if (jobId == null) {
        resolve(false);
        return;
      }
      let stop = null;
      let ended = false;
      let stall = null;
      const end = (ok) => {
        if (ended) return;
        ended = true;
        clearTimeout(stall);
        stop?.();
        resolve(ok);
      };
      const cancel = () => {
        if (ended) return;
        daemonCall('mobile.attachment.cancel', { jobId }).catch(() => {});
        end(false);
      };
      const arm = () => {
        clearTimeout(stall);
        stall = setTimeout(cancel, STALL_MS);
      };
      // The user removed the part while it downloads: the job goes too.
      cancels.set(section, cancel);
      if (cancels.removed?.has(section)) {
        cancel();
        return;
      }
      arm();
      stop = watchJob(jobId, (kind) => {
        if (kind === 'progress') arm();
        else end(kind === 'done');
      });
      if (ended) stop();
    }),
    () => false,
  );
}

/** Desktop's rich text toolbar (RichTextEditor.jsx) as marks on the plain body: bold, italic, lists, link. */
function FormatBar({ disabled, onMark }) {
  const t = useT();
  const items = [
    ['bold', 'mobile.compose.bold', Bold],
    ['italic', 'mobile.compose.italic', Italic],
    ['bullets', 'editor.bulletList', List],
    ['numbers', 'editor.numberedList', ListOrdered],
    ['link', 'editor.insertLink', Link2],
  ];
  return (
    <div className="mv-compose__format" role="group" aria-label={t('mobile.compose.formatting')}>
      {items.map(([kind, key, Icon]) => (
        // Pointer down keeps the body's selection (a tap would blur it first).
        <button key={kind} type="button" className="mv-compose__format-btn" data-mv-format={kind} aria-label={t(key)} disabled={disabled}
          onPointerDown={(e) => e.preventDefault()} onClick={() => onMark(kind)}>
          <Icon size={18} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

export default function Compose({ accountId, fromEmail, mode = 'new', original = null, draftId: openDraft = null, starter = '', prefill = null, onClose }) {
  const t = useT();
  // `prefill` ({ to, subject, text }): a new message someone else wrote the start of (Help's bug report).
  const [to, setTo] = useState(() => ({ entries: splitList(prefill?.to), text: '' }));
  const [cc, setCc] = useState({ entries: [], text: '' });
  const [bcc, setBcc] = useState({ entries: [], text: '' });
  const [showCc, setShowCc] = useState(false);
  const [subject, setSubject] = useState(prefill?.subject || '');
  const [text, setText] = useState(prefill?.text || '');
  // The format bar was used: the message goes out with an HTML part from its marks (compose.js applyMark).
  const [formatted, setFormatted] = useState(false);
  const bodyRef = useRef(null);
  const [linking, setLinking] = useState(null); // { start, end } while the link sheet is open
  const [linkUrl, setLinkUrl] = useState('');
  const [attachments, setAttachments] = useState([]); // [{ handle, name, size, mime, forwarded? }]
  const [fetching, setFetching] = useState([]); // forwarded parts: [{ section, filename, size, failed? }]
  const [notes, setNotes] = useState([]); // translated one-liners: a left-out forward, an unreadable pick
  const [error, setError] = useState(null); // a message key, or a send refusal's { key, vars }
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [later, setLater] = useState(false);
  const [remind, setRemind] = useState(0); // follow-up reminder in days, 0 for none
  const [identities, setIdentities] = useState([]); // [{ address, label }]: the From picker's
  const [from, setFrom] = useState('');
  const [picking, setPicking] = useState(false); // the templates sheet
  const [fromOpen, setFromOpen] = useState(false); // the From sheet
  const [followOpen, setFollowOpen] = useState(false); // the Follow up sheet
  // The account this compose belongs to: the one it opened on, until a From pick moves it.
  const [acct, setAcct] = useState(accountId);
  const acctRef = useRef(accountId);
  const accounts = useMobileStore((s) => s.accounts);
  const [reminding, setReminding] = useState(null); // null | { later } : the attachment question
  const templates = useMobileStore((s) => s.prefs.templates) || [];
  const caret = useRef(null); // where a template goes: the body's caret, once it had one
  const quote = useRef(''); // the quote prepare put under the body: not the user's words
  const sigBlock = useRef(''); // the signature put above the quote ("\n\n-- \n..."): not theirs either
  const premium = usePremium();
  const remindOffered = useMobileStore((s) => s.accounts.find((a) => a.id === acct)?.kind !== 'graph');
  const [edits, setEdits] = useState(0);

  const threading = useRef({ inReplyTo: '', references: '' });
  const touched = useRef(new Set());
  // The draft's id only once its stored version is loaded: nothing may save over it before.
  const draftId = useRef(null);
  const [loading, setLoading] = useState(Boolean(openDraft));
  // The account's signature (Settings > Accounts, or the desktop's), read once: '' for none, or
  // when it or signatures overall are off. A reopened draft already has its text: none added.
  const signature = useRef(null);
  // An account's settings (its signature, aliases and `sendAs`), read once each, whichever screen
  // part asks first: this compose's own, and the others' when the From sheet lists them.
  const settingsCache = useRef(new Map());
  const settingsFor = useCallback((id) => {
    if (!settingsCache.current.has(id)) {
      settingsCache.current.set(id, daemonCall('mobile.accountSettings.get', { accountId: id }).catch(() => null));
    }
    return settingsCache.current.get(id);
  }, []);
  if (signature.current === null) {
    signature.current = openDraft
      ? Promise.resolve('')
      : settingsFor(accountId).then((s) => (s ? signatureFor(s) : ''));
  }
  /** The signature of `id`, the account the message is from: the opening account's read, else that account's own. */
  const signatureOf = (id) => (id === accountId ? signature.current : settingsFor(id).then((s) => (s ? signatureFor(s) : '')));
  const [shownMode, setShownMode] = useState(mode);
  const modeRef = useRef(mode);
  modeRef.current = shownMode;
  const cancels = useRef(Object.assign(new Map(), { removed: new Set() }));
  const timer = useRef(null);
  const stopped = useRef(false);
  const chain = useRef(Promise.resolve());
  const removedSections = cancels.current.removed;
  const live = useRef(true);
  const sheet = useRef(null);
  const scroller = useRef(null);

  // What a save or a send carries, typed-but-uncommitted addresses included.
  const committed = (field) => commitText(field.entries, field.text, { all: true }).entries;
  const current = () => ({
    to: committed(latest.current.to),
    cc: committed(latest.current.cc),
    bcc: committed(latest.current.bcc),
    subject: latest.current.subject,
    text: latest.current.text,
    attachments: latest.current.attachments,
    ...(latest.current.formatted ? { formatted: true } : {}),
    ...(latest.current.identities.length > 1 && latest.current.from ? { from: latest.current.from } : {}),
    ...sigPictures(),
    ...threading.current,
  });
  // A signature with pictures goes out as HTML in its block's place while the block is still in
  // the text (signatureHtml.js); the HTML is the account the message is from's.
  const sigHtml = useRef({ accountId: null, html: '' });
  const sigPictures = () => {
    const block = sigBlock.current.trim();
    const { accountId: owner, html } = sigHtml.current;
    return html && block && owner === acctRef.current && latest.current.text.includes(block) ? { signatureText: block, signatureHtml: html } : {};
  };
  const latest = useRef(null);
  latest.current = { to, cc, bcc, subject, text, attachments, from, identities, formatted };

  const locked = useRef(Boolean(openDraft));
  const edit = (name) => {
    if (locked.current) return;
    touched.current.add(name);
    setEdits((n) => n + 1);
  };

  // ── Drafts ────────────────────────────────────────────────────────────────
  const saveNow = useCallback(() => {
    clearTimeout(timer.current);
    // Resolves true once saved (or nothing needed saving), false when the engine refused.
    const run = chain.current.then(async () => {
      if (stopped.current) return true;
      const fields = current();
      if (isEmpty(fields)) return true; // leaving deletes it; nothing worth a row meanwhile
      try {
        const reply = await daemonCall('mobile.drafts.save', {
          ...(draftId.current ? { id: draftId.current } : {}),
          accountId: acctRef.current,
          ...fieldsOf(fields),
          mode: modeRef.current,
        });
        if (reply?.id) draftId.current = reply.id;
        return true;
      } catch {
        // Autosave is a safety net: the next edit tries again.
        return false;
      }
    });
    chain.current = run.then(() => undefined);
    return run;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Stops autosave for good (until a refused send re-arms it) and waits for a save in flight. */
  const stopSaving = useCallback(() => {
    stopped.current = true;
    clearTimeout(timer.current);
    return chain.current;
  }, []);

  useEffect(() => {
    if (edits === 0 || stopped.current) return undefined;
    clearTimeout(timer.current);
    timer.current = setTimeout(saveNow, AUTOSAVE_MS);
    return undefined;
  }, [edits, saveNow]);

  // The app going to the background saves at once; leaving the screen otherwise is decided below.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onHide = () => {
      if (document.visibilityState === 'hidden' && touched.current.size && !stopped.current) saveNow();
    };
    const onPageHide = () => { if (touched.current.size && !stopped.current) saveNow(); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [saveNow]);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      clearTimeout(timer.current);
      // Unmounted without leaving through the screen (the account went away): keep what was typed.
      if (touched.current.size && !stopped.current) saveNow();
    };
  }, [saveNow]);

  // ── A saved draft, reopened ───────────────────────────────────────────────
  useEffect(() => {
    if (!openDraft) return;
    (async () => {
      let d = null;
      try {
        d = await daemonCall('mobile.drafts.get', { id: openDraft });
      } catch {
        d = null;
      }
      if (!live.current) return;
      if (!d) {
        // The stored draft stays as it is: no save, no delete, nothing to send from here.
        stopped.current = true;
        setLoading(false);
        setError('mobile.drafts.loadFailed');
        return;
      }
      threading.current = { inReplyTo: d.inReplyTo || '', references: d.references || '' };
      setTo({ entries: splitList(d.to), text: '' });
      setCc({ entries: splitList(d.cc), text: '' });
      setBcc({ entries: splitList(d.bcc), text: '' });
      if (splitList(d.cc).length || splitList(d.bcc).length) setShowCc(true);
      setSubject(d.subject || '');
      setText(d.text || '');
      setFormatted(d.formatted === true);
      setAttachments((Array.isArray(d.attachments) ? d.attachments : []).map((a) => ({ handle: a.handle, name: a.name, size: a.size, mime: a.mime })));
      if (d.from) setFrom(d.from);
      if (Object.hasOwn(TITLE_KEYS, d.mode)) setShownMode(d.mode);
      draftId.current = openDraft;
      locked.current = false;
      setLoading(false);
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── From: the account's addresses ────────────────────────────────────────
  const fromDefault = useRef('');
  const rehomed = useRef(null); // { address }: a From pick moved the compose, its settings still to come
  const known = accounts.find((a) => a.id === acct);
  const login = known?.email || (acct === accountId ? fromEmail : '');
  useEffect(() => {
    let current = true;
    settingsFor(acct).then((s) => {
      const move = rehomed.current;
      if (!live.current || !current || (!s && !move)) return;
      rehomed.current = null;
      const list = identitiesOf(login, s);
      fromDefault.current = defaultFrom(list, s);
      setIdentities(list);
      if (!move) {
        // A reopened draft's own From wins over the default.
        setFrom((cur) => cur || fromDefault.current);
        return;
      }
      const wanted = list.find((i) => i.address.toLowerCase() === move.address.toLowerCase());
      setFrom(wanted ? wanted.address : fromDefault.current);
      // The new account's signature takes the old one's place; a reopened draft has its own text.
      if (sigBlock.current || !openDraft) {
        const sig = s ? signatureFor(s) : '';
        const next = sig ? withSignature('', sig) : '';
        const old = sigBlock.current; // read now: the updater below runs at the next render
        setText((cur) => swapSignature(cur, old, next, { quote: quote.current }));
        sigBlock.current = next;
      }
    });
    return () => { current = false; };
  }, [acct]); // eslint-disable-line react-hooks/exhaustive-deps
  // The signature HTML of the account the message is from (pictures only; sigPictures above).
  useEffect(() => {
    let on = true;
    const id = acct;
    settingsFor(id).then((s) => { if (on) sigHtml.current = { accountId: id, html: s ? signatureHtmlFor(s) : '' }; });
    return () => { on = false; };
  }, [acct, settingsFor]);

  /** A pick in the From sheet: an address of this account, or of another, which moves the compose. */
  const pickFrom = ({ accountId: id, address }) => {
    setFromOpen(false);
    if (locked.current) return;
    haptic.selection();
    if (id === acctRef.current) {
      setFrom(address);
      edit('from');
      return;
    }
    rehomed.current = { address };
    acctRef.current = id;
    setAcct(id);
    setIdentities([]);
    setFrom('');
    if (accounts.find((a) => a.id === id)?.kind === 'graph') setRemind(0);
    edit('from');
  };
  /** A pick in the Follow up sheet; a day count without Premium opens the paywall instead. */
  const pickFollowUp = (days) => {
    setFollowOpen(false);
    if (days > 0 && !premium) {
      setRemind(0);
      openPaywall('followUp');
      return;
    }
    haptic.selection();
    setRemind(days);
  };
  // A reopened draft's From the account no longer sends from (an alias removed since): the
  // default again, whichever of the draft and the addresses came in first. Spelled as listed.
  useEffect(() => {
    if (!identities.length || !from) return;
    const listed = identities.find((i) => i.address.toLowerCase() === from.trim().toLowerCase());
    if (!listed) setFrom(fromDefault.current);
    else if (listed.address !== from) setFrom(listed.address);
  }, [identities, from]);

  // ── A new message starts with the signature ──────────────────────────────
  useEffect(() => {
    if (mode !== 'new' || openDraft) return;
    signature.current.then((sig) => {
      // A From pick moved the compose already: the new account's signature is its own to place.
      if (!sig || !live.current || touched.current.has('text') || acctRef.current !== accountId) return;
      sigBlock.current = withSignature('', sig);
      setText((cur) => (cur ? cur : sigBlock.current));
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Prepare (reply, reply all, forward) ───────────────────────────────────
  useEffect(() => {
    if (mode === 'new' || !original) return undefined;
    ensureAttachmentEvents();
    const params = {
      accountId,
      mode,
      folder: original.folder,
      uid: original.uid,
      originalLabel: t('mobile.compose.originalMessage'),
      ...(original.dateMs ? { dateLabel: formatFullDate(original.dateMs) } : {}),
      fromLabel: t('common.from'),
      dateFieldLabel: t('mobile.compose.quoteDate'),
      subjectLabel: t('compose.subject'),
    };
    const fill = (field, value, setter) => { if (!touched.current.has(field)) setter(value); };
    const forwardsOf = (list) => (Array.isArray(list) ? list : [])
      .map((a) => ({ handle: a.handle, name: a.name, size: a.size, mime: a.mime, section: a.section, forwarded: true }));

    (async () => {
      let p;
      try {
        p = await daemonCall('mobile.compose.prepare', params);
      } catch {
        if (live.current) setNotes((n) => [...n, t('mobile.compose.prepareFailed')]);
        return;
      }
      if (!live.current || !p) return;
      threading.current = { inReplyTo: p.inReplyTo || '', references: p.references || '' };
      quote.current = p.quoteText || '';
      fill('to', { entries: splitList(p.to), text: '' }, setTo);
      const ccEntries = splitList(p.cc);
      fill('cc', { entries: ccEntries, text: '' }, setCc);
      if (ccEntries.length) setShowCc(true);
      fill('subject', p.subject || '', setSubject);
      // Room to write, the signature of the account the message is from now (a From pick may have
      // moved it while this was out), then the quote.
      let sig = await signatureOf(acctRef.current);
      if (!live.current) return;
      if (acctRef.current !== accountId) sig = await signatureOf(acctRef.current);
      if (!live.current) return;
      if (sig) sigBlock.current = withSignature('', sig);
      fill('text', `${starter}${sig ? `${withSignature('', sig)}${p.quoteText ? `\n\n${p.quoteText}` : ''}` : initialText(p.quoteText || '')}`, setText);
      setAttachments((list) => [...list, ...forwardsOf(p.attachments)]);
      const pending = Array.isArray(p.pending) ? p.pending : [];
      if (!pending.length) return;

      setFetching(pending.map((a) => ({ section: a.section, filename: a.filename, size: a.size })));
      const results = await Promise.all(pending.map((a) => fetchPart(accountId, original.folder, original.uid, a.section, cancels.current).then((ok) => {
        // A failed or stalled part shows as failed at once (removable); Send waits for no one.
        if (!ok && live.current) setFetching((list) => list.map((f) => (f.section === a.section ? { ...f, failed: true } : f)));
        return ok;
      })));
      if (!live.current) return;
      let again = null;
      if (results.some(Boolean)) {
        try {
          again = await daemonCall('mobile.compose.prepare', params);
        } catch {
          again = null;
        }
      }
      if (!live.current) return;
      const missing = again && Array.isArray(again.pending) ? again.pending.map((a) => a.section) : pending.map((a) => a.section);
      if (again) {
        // The second answer lists every forwarded part again; the user's removals still hold.
        const kept = forwardsOf(again.attachments).filter((a) => a.section == null || !removedSections.has(a.section));
        setAttachments((list) => [...list.filter((a) => !a.forwarded), ...kept]);
      }
      const left = pending.filter((a) => missing.includes(a.section) && !removedSections.has(a.section));
      if (left.length) {
        setNotes((n) => [...n, ...left.map((a) => t('mobile.compose.forwardMissing', { name: displayText(a.filename, '') || t('mobile.viewer.attachment') }))]);
      }
      setFetching([]);
    })();
    return undefined;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Attach ────────────────────────────────────────────────────────────────
  const pick = async (kind) => {
    setAttaching(false);
    let items;
    try {
      items = await pickFiles(kind);
    } catch (err) {
      if (live.current && err?.code !== 'BUSY') setNotes((n) => [...n, t('mobile.compose.pickFailed')]);
      return;
    }
    if (!live.current) return;
    const good = items.filter((a) => !a.error);
    const bad = items.filter((a) => a.error);
    if (bad.length) setNotes((n) => [...n, ...bad.map((a) => t('mobile.compose.unreadable', { name: displayText(a.name, '') || t('mobile.viewer.attachment') }))]);
    if (good.length) {
      setAttachments((list) => [...list, ...good]);
      edit('attachments');
    }
  };
  const removeFetching = (part) => {
    removedSections.add(part.section);
    cancels.current.get(part.section)?.();
    setFetching((list) => list.filter((f) => f.section !== part.section));
  };
  const removeAttachment = (at) => {
    if (locked.current) return;
    const gone = attachments[at];
    if (gone?.forwarded && gone.section != null) removedSections.add(gone.section);
    setAttachments((list) => list.filter((_, i) => i !== at));
    edit('attachments');
  };

  // ── Send ──────────────────────────────────────────────────────────────────
  const toAll = useMemo(() => commitText(to.entries, to.text, { all: true }).entries, [to]);
  const ccAll = useMemo(() => commitText(cc.entries, cc.text, { all: true }).entries, [cc]);
  const bccAll = useMemo(() => commitText(bcc.entries, bcc.text, { all: true }).entries, [bcc]);
  const invalid = [...toAll, ...ccAll, ...bccAll].some((e) => !isValidEntry(e));
  const noTo = toAll.length === 0;
  const canSend = !sending && !locked.current && !noTo && !invalid && !fetching.some((f) => !f.failed);

  /** Sends now, or at `sendAtMs` (unix ms) when given. */
  const send = async (sendAtMs = null) => {
    setLater(false);
    if (!canSend) return;
    // What is still in an input goes out as a chip.
    setTo({ entries: toAll, text: '' });
    setCc({ entries: ccAll, text: '' });
    setBcc({ entries: bccAll, text: '' });
    setSending(true);
    setError(null);
    await stopSaving();
    const id = draftId.current;
    // Undo send (`sendDelay`): a message sent now waits that long in the outbox, with Undo.
    const hold = sendAtMs == null ? useMobileStore.getState().prefs.sendDelay || 0 : 0;
    // Computed once: the Undo offer ends when the message is due, however long the send took.
    const heldUntil = hold > 0 ? Date.now() + hold * 1000 : null;
    const fields = fieldsOf(current());
    let sent = null;
    try {
      sent = await daemonCall('mobile.compose.send', {
        accountId: acct, ...(id ? { draftId: id } : {}), ...fields,
        ...(sendAtMs != null ? { sendAtMs } : heldUntil != null ? { sendAtMs: heldUntil } : {}),
        ...(remind > 0 && remindOffered ? { remindAfterDays: remind } : {}),
      });
    } catch (err) {
      if (!live.current) return;
      stopped.current = false;
      setSending(false);
      haptic.notify('error');
      // Premium ended since the reminder was chosen (a send-later time is checked first).
      const reminderRefused = err?.code === 'PREMIUM_REQUIRED' && remind > 0 && sendAtMs == null;
      setError(reminderRefused ? 'compose.remind.upsell' : sendError(err));
      scroller.current?.scrollTo?.({ top: 0 });
      return;
    }
    if (heldUntil != null && sent?.id) useMobileStore.getState().offerUndoSend(sent.id, acct, fields, heldUntil);
    haptic.notify('success');
    useMobileStore.getState().loadOutbox();
    onClose();
  };

  /** The message talks about an attachment and carries none (and the reminder is on). */
  const forgotAttachment = () => {
    if (useMobileStore.getState().prefs.attachmentReminder === false) return false;
    const all = latest.current.text;
    const at = quote.current ? all.indexOf(quote.current) : -1;
    return missingAttachment({
      mode: modeRef.current,
      subject: latest.current.subject,
      bodyText: at >= 0 ? all.slice(0, at) : all,
      attachmentCount: latest.current.attachments.length + fetching.filter((f) => !f.failed).length,
    });
  };
  /** Send (or open Send later), asking first about a forgotten attachment. */
  const trySend = (later) => {
    if (!canSend) return;
    if (forgotAttachment()) setReminding({ later });
    else if (later) setLater(true);
    else send();
  };
  const sendAnyway = () => {
    const r = reminding;
    setReminding(null);
    if (r?.later) setLater(true);
    else send();
  };

  // ── AI ────────────────────────────────────────────────────────────────────
  const aiEnabled = useMobileStore((s) => s.prefs.aiEnabled === true);
  const ai = useAiAction();
  const [aiPicking, setAiPicking] = useState(false);
  const closeAiPicking = useCallback(() => setAiPicking(false), []);
  useEffect(() => {
    if (ai.error) {
      useMobileStore.setState({ notice: { id: Date.now(), key: ai.error } });
      ai.clearError();
    }
  }, [ai.error]); // eslint-disable-line react-hooks/exhaustive-deps
  // What the user wrote, and the signature and quote under it, which a rewrite keeps: AI is
  // given only the user's words.
  const splitQuote = (cur) => {
    const quoted = quote.current ? `\n\n${quote.current}` : '';
    let [own, tail] = quoted && cur.endsWith(quoted) ? [cur.slice(0, -quoted.length), quoted] : [cur, ''];
    const sig = sigBlock.current;
    if (sig && own.endsWith(sig)) [own, tail] = [own.slice(0, -sig.length), `${sig}${tail}`];
    return [own, tail];
  };
  const runAi = (action, tone) => {
    setAiPicking(false);
    if (locked.current) return;
    const [own] = splitQuote(latest.current.text);
    const params = ['shorten', 'tone'].includes(action)
      ? { action, accountId: acct, text: own, ...(tone ? { tone } : {}) }
      : { action, accountId, folder: original.folder, uid: original.uid };
    ai.start(params, (result) => {
      if (!live.current || locked.current) return;
      setText((cur) => {
        const [mine, tail] = splitQuote(cur);
        return ['actionItems', 'summarize'].includes(action) ? `${result}\n\n${mine}${tail}` : `${result}${tail}`;
      });
      edit('text');
    });
  };
  const aiActions = [
    ...(original ? [['draftReply', null, 'ai.actions.draftReply']] : []),
    ['shorten', null, 'ai.actions.shorten'],
    ['tone', 'casual', 'ai.actions.tone.casual'],
    ['tone', 'formal', 'ai.actions.tone.formal'],
    ['tone', 'friendly', 'ai.actions.tone.friendly'],
    ...(original ? [['actionItems', null, 'ai.actions.actionItems'], ['summarize', null, 'ai.actions.summarize']] : []),
  ];

  const applyTemplate = (tpl) => {
    setPicking(false);
    if (locked.current) return;
    setText((cur) => insertTemplate(cur, tpl.body || '', caret.current));
    caret.current = null;
    edit('text');
  };

  // ── Leave ─────────────────────────────────────────────────────────────────
  const discard = useCallback(async () => {
    setConfirming(false);
    await stopSaving();
    const id = draftId.current;
    draftId.current = null;
    if (id) await daemonCall('mobile.drafts.delete', { id }).catch(() => {});
    onClose();
  }, [stopSaving, onClose]);

  const saveAndLeave = useCallback(async () => {
    setConfirming(false);
    setError(null);
    const ok = await saveNow();
    if (!live.current) return;
    if (!ok) {
      // Leaving now would lose the message: stay, and say why.
      setError('mobile.compose.saveFailed');
      scroller.current?.scrollTo?.({ top: 0 });
      return;
    }
    stopped.current = true;
    onClose();
  }, [saveNow, onClose]);

  const requestLeave = useCallback(() => {
    if (touched.current.size === 0) {
      // Nothing changed here: a reopened draft stays as it was.
      stopSaving().then(onClose);
      return;
    }
    if (isEmpty(current())) discard();
    else setConfirming(true);
  }, [discard, stopSaving, onClose]); // eslint-disable-line react-hooks/exhaustive-deps
  const keepEditing = useCallback(() => setConfirming(false), []);
  const closeAttach = useCallback(() => setAttaching(false), []);
  const closeLater = useCallback(() => setLater(false), []);
  const closePicking = useCallback(() => setPicking(false), []);
  const closeReminding = useCallback(() => setReminding(null), []);
  const closeFrom = useCallback(() => setFromOpen(false), []);
  const closeFollow = useCallback(() => setFollowOpen(false), []);
  // The format bar (FormatBar): a mark on the body's selection; a link asks for its address first.
  const mark = (kind, url) => {
    const el = bodyRef.current;
    if (!el || locked.current) return;
    const sel = kind === 'link' && url !== undefined && linking ? linking : { start: el.selectionStart ?? text.length, end: el.selectionEnd ?? text.length };
    if (kind === 'link' && url === undefined) {
      setLinkUrl('https://');
      setLinking(sel);
      return;
    }
    const r = applyMark(text, sel.start, sel.end, kind, url);
    setText(r.text);
    setFormatted(true);
    edit('text');
    caret.current = r.end;
    requestAnimationFrame?.(() => { try { el.focus(); el.setSelectionRange(r.start, r.end); } catch { /* gone */ } });
  };
  const closeLink = useCallback(() => setLinking(null), []);
  // The contacts picker (ContactsSheet.jsx): which recipient line it adds to, or null.
  const [contactsFor, setContactsFor] = useState(null);
  const closeContacts = useCallback(() => setContactsFor(null), []);

  useBackLayer(!confirming && !attaching && !later && !picking && !reminding && !aiPicking && !fromOpen && !followOpen && !contactsFor && !linking, requestLeave, '.mv-compose');
  useBackLayer(Boolean(contactsFor), closeContacts);
  useBackLayer(Boolean(linking), closeLink);
  useBackLayer(fromOpen, closeFrom);
  useBackLayer(followOpen, closeFollow);
  useBackLayer(picking, closePicking);
  useBackLayer(aiPicking, closeAiPicking);
  useBackLayer(Boolean(reminding), closeReminding);
  useBackLayer(confirming, keepEditing);
  useBackLayer(attaching, closeAttach);
  useBackLayer(later, closeLater);
  useKeyboardViewport(sheet, scroller);

  const title = t(TITLE_KEYS[shownMode] || TITLE_KEYS.new);
  const accountsList = accounts.some((a) => a.id === accountId) ? accounts : [{ id: accountId, email: fromEmail, displayName: '' }, ...accounts];
  const fromSwitchable = identities.length > 1 || accountsList.length > 1;
  let hint = null;
  if (invalid) hint = t('mobile.compose.invalidAddress');
  else if (noTo && (ccAll.length || bccAll.length)) hint = t('mobile.compose.needTo');

  return (
    <section ref={sheet} className="mv-kb-layer mv-compose" role="dialog" aria-modal="true" aria-label={title}>
      <header className="mv-compose__bar">
        <BackButton data-mv-compose-close onClick={requestLeave} />
        <h1 className="mv-compose__title">{title}</h1>
        <Button
          variant="primary"
          size="touch"
          className={sending ? 'mv-send--busy' : undefined}
          data-mv-send
          aria-label={sending ? t('mobile.compose.sending') : t('compose.send')}
          aria-busy={sending ? 'true' : undefined}
          disabled={!canSend}
          onClick={() => trySend(false)}
        >
          {sending && <span className="mv-chip__spinner" aria-hidden="true" />}
          {sending ? t('mobile.compose.sending') : t('compose.send')}
        </Button>
      </header>
      <div ref={scroller} className="mv-compose__scroll">
        {error && <p className="mv-compose__error" role="alert">{typeof error === 'string' ? t(error) : t(error.key, error.vars)}</p>}
        <div className="mv-compose__line" data-mv-from>
          <span className="mv-compose__label">{t('common.from')}</span>
          {fromSwitchable ? (
            <FromChip accounts={accountsList} loadSettings={settingsFor} onPick={pickFrom} account={known || { email: login, id: acct }} address={from || login} disabled={loading || locked.current} onOpen={() => setFromOpen(true)} />
          ) : (
            <span className="mv-compose__from" dir="auto">{login}</span>
          )}
        </div>
        <RecipientField
          label={t('common.to')}
          entries={to.entries}
          text={to.text}
          readOnly={loading || locked.current}
          onChange={(v) => { if (!locked.current) { setTo(v); edit('to'); } }}
          onPick={() => setContactsFor('to')}
          trailing={showCc ? null : (
            <Button variant="link" size="touch" className="mv-compose__cc-toggle" onClick={() => setShowCc(true)}>{t('mobile.compose.showCc')}</Button>
          )}
        />
        {showCc && (
          <>
            <RecipientField label={t('mobile.compose.cc')} entries={cc.entries} text={cc.text} readOnly={loading || locked.current} onChange={(v) => { if (!locked.current) { setCc(v); edit('cc'); } }} onPick={() => setContactsFor('cc')} />
            <RecipientField label={t('mobile.compose.bcc')} entries={bcc.entries} text={bcc.text} readOnly={loading || locked.current} onChange={(v) => { if (!locked.current) { setBcc(v); edit('bcc'); } }} onPick={() => setContactsFor('bcc')} />
          </>
        )}
        {hint && <p className="mv-compose__hint">{hint}</p>}
        <div className="mv-compose__line">
          <label className="mv-compose__label" htmlFor="mv-compose-subject">{t('compose.subject')}</label>
          <input
            id="mv-compose-subject"
            className="mv-compose__input"
            dir="auto"
            value={subject}
            readOnly={loading || locked.current}
            onChange={(e) => { if (!locked.current) { setSubject(e.target.value); edit('subject'); } }}
          />
        </div>
        {(attachments.length > 0 || fetching.length > 0) && (
          <ul className="mv-compose__files" aria-label={t('common.attachmentCount', { count: attachments.length + fetching.length })}>
            {attachments.map((a, i) => (
              <li key={a.handle} className="mv-compose__file">
                <span className="mv-compose__file-name" dir="auto">{displayText(a.name, '') || t('mobile.viewer.attachment')}</span>
                <span className="mv-compose__file-size">{formatSize(a.size)}</span>
                <button type="button" className="mv-rcpt__remove mv-compose__file-remove" aria-label={t('mobile.compose.removeAttachment', { name: a.name || '' })} onClick={() => removeAttachment(i)}>
                  <CloseIcon />
                </button>
              </li>
            ))}
            {fetching.map((a) => {
              const name = displayText(a.filename, '') || t('mobile.viewer.attachment');
              return (
                <li key={`fetch:${a.section}`} className={`mv-compose__file mv-compose__file--pending${a.failed ? ' mv-compose__file--failed' : ''}`} data-mv-fetching={a.section}>
                  <span className="mv-compose__file-name" dir="auto">{name}</span>
                  <span className="mv-compose__file-size" role="status">{a.failed ? t('mobile.compose.downloadFailed') : t('mobile.compose.downloading')}</span>
                  <button type="button" className="mv-rcpt__remove mv-compose__file-remove" aria-label={t('mobile.compose.removeAttachment', { name })} onClick={() => removeFetching(a)}>
                    <CloseIcon />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {notes.map((note, i) => (
          // eslint-disable-next-line react/no-array-index-key -- notes only grow
          <p key={i} className="mv-compose__note" role="status">{note}</p>
        ))}
        <FormatBar disabled={loading || locked.current} onMark={mark} />
        <textarea
          ref={bodyRef}
          className="mv-compose__body"
          aria-label={t('mobile.compose.body')}
          dir="auto"
          value={text}
          readOnly={loading || locked.current}
          placeholder={loading ? t('mobile.drafts.loading') : t('compose.writeMessage')}
          onChange={(e) => { if (!locked.current) { setText(e.target.value); edit('text'); } }}
          onSelect={(e) => { caret.current = e.target.selectionStart; }}
        />
      </div>
      {remind > 0 && remindOffered && <FollowUpChip days={remind} onClear={() => setRemind(0)} />}
      <div className="mv-compose__tools" role="toolbar" aria-label={t('mobile.actions.toolbar')}>
        <ToolButton icon={PaperclipIcon} caption={t('mobile.compose.attach')} disabled={locked.current} onClick={() => setAttaching(true)} />
        <ToolButton icon={ClockIcon} caption={t('mobile.compose.later')} label={t('mobile.compose.sendLater')} data-mv-send-later-open disabled={!canSend} onClick={() => trySend(true)} />
        {templates.length > 0 && (
          <ToolButton icon={TemplateIcon} caption={t('compose.templates')} data-mv-templates-open disabled={loading || locked.current} onClick={() => setPicking(true)} />
        )}
        {aiEnabled && (
          <ToolButton icon={AiIcon} caption={t('settings.tab.aiProviders')} data-mv-ai-open disabled={loading || locked.current || ai.busy} onClick={() => setAiPicking(true)} />
        )}
        {remindOffered && (
          <ToolButton icon={BellIcon} caption={t('mobile.compose.followUp')} data-mv-followup-open data-mv-active={remind > 0 ? '' : undefined} disabled={locked.current} onClick={() => setFollowOpen(true)} />
        )}
      </div>
      {fromOpen && <FromSheet accounts={accountsList} current={{ accountId: acct, address: from || login }} loadSettings={settingsFor} onPick={pickFrom} onClose={closeFrom} />}
      {linking && (
        <Sheet kind="sheet" label={t('editor.insertLink')} onClose={closeLink}>
          <form className="mv-folderop" onSubmit={(e) => { e.preventDefault(); const u = linkUrl.trim(); if (/^(https?:\/\/\S+|mailto:\S+)$/i.test(u)) { mark('link', u); setLinking(null); } }}>
            <div className="mv-sheet__grip" aria-hidden="true" />
            <h2 className="mv-sheet__title">{t('editor.insertLink')}</h2>
            <input className="mv-folderop__input" type="url" inputMode="url" autoCapitalize="off" autoCorrect="off" aria-label={t('editor.link.url')}
              value={linkUrl} autoFocus onChange={(e) => setLinkUrl(e.target.value)} />
            <div className="mv-acct__actions">
              <Button variant="secondary" size="touch" onClick={closeLink}>{t('common.cancel')}</Button>
              <Button variant="primary" size="touch" type="submit" disabled={!/^(https?:\/\/\S+|mailto:\S+)$/i.test(linkUrl.trim())}>{t('common.done')}</Button>
            </div>
          </form>
        </Sheet>
      )}
      {contactsFor && (() => {
        const lines = { to: [to, setTo, t('common.to')], cc: [cc, setCc, t('mobile.compose.cc')], bcc: [bcc, setBcc, t('mobile.compose.bcc')] };
        const [value, set, label] = lines[contactsFor];
        return (
          <ContactsSheet field={label} accountId={acct} exclude={value.entries} onClose={closeContacts}
            onPick={(entry) => { if (!locked.current) { set((v) => ({ ...v, entries: [...v.entries, entry] })); edit(contactsFor); } }} />
        );
      })()}
      {followOpen && <FollowUpSheet value={remind} premium={premium} onPick={pickFollowUp} onClose={closeFollow} />}
      {confirming && (
        <Sheet kind="sheet" label={t('mobile.compose.leaveTitle')} onClose={keepEditing}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{t('mobile.compose.leaveTitle')}</h2>
          <div className="mv-sheet__actions">
            <button type="button" className="mv-sheet__action" onClick={saveAndLeave}>{t('mobile.compose.saveDraft')}</button>
            <button type="button" className="mv-sheet__action mv-sheet__action--danger" onClick={discard}>{t('common.discard')}</button>
            <button type="button" className="mv-sheet__action" onClick={keepEditing}>{t('mobile.compose.keepEditing')}</button>
          </div>
        </Sheet>
      )}
      {later && <SendLater title={t('mobile.compose.sendLater')} onPick={(at) => send(at)} onClose={closeLater} />}
      {picking && (
        <Sheet kind="sheet" label={t('compose.templates')} onClose={closePicking}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{t('compose.templates')}</h2>
          <div className="mv-sheet__actions">
            {templates.map((tpl, i) => (
              // eslint-disable-next-line react/no-array-index-key -- an imported template may have no id
              <button key={i} type="button" className="mv-sheet__action" dir="auto" onClick={() => applyTemplate(tpl)}>{tpl.name}</button>
            ))}
            <button type="button" className="mv-sheet__action" onClick={closePicking}>{t('common.cancel')}</button>
          </div>
        </Sheet>
      )}
      {aiPicking && (
        <Sheet kind="sheet" label={t('settings.tab.aiProviders')} onClose={closeAiPicking}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{t('settings.tab.aiProviders')}</h2>
          <div className="mv-sheet__actions">
            {aiActions.filter(([, tone]) => !tone).map(([action, , key]) => (
              <button key={action} type="button" className="mv-sheet__action" data-mv-ai-action={action} onClick={() => runAi(action)}>{t(key)}</button>
            ))}
            <h3 className="mv-sheet__title">{t('ai.actions.tone')}</h3>
            {aiActions.filter(([, tone]) => tone).map(([action, tone, key]) => (
              <button key={tone} type="button" className="mv-sheet__action" data-mv-ai-action={`${action}:${tone}`} onClick={() => runAi(action, tone)}>{t(key)}</button>
            ))}
            <button type="button" className="mv-sheet__action" onClick={closeAiPicking}>{t('common.cancel')}</button>
          </div>
        </Sheet>
      )}
      {ai.sheet}
      {reminding && (
        <Sheet kind="sheet" label={t('compose.attachmentReminder.title')} onClose={closeReminding}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{t('compose.attachmentReminder.title')}</h2>
          <p className="mv-sheet__text">{t('compose.attachmentReminder.description')}</p>
          <div className="mv-sheet__actions">
            <button type="button" className="mv-sheet__action" onClick={() => { setReminding(null); setAttaching(true); }}>{t('compose.attachmentReminder.attach')}</button>
            <button type="button" className="mv-sheet__action" onClick={sendAnyway}>{t('compose.attachmentReminder.sendAnyway')}</button>
            <button type="button" className="mv-sheet__action" onClick={closeReminding}>{t('common.cancel')}</button>
          </div>
        </Sheet>
      )}
      {attaching && (
        <Sheet kind="sheet" label={t('mobile.compose.attach')} onClose={closeAttach}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{t('mobile.compose.attach')}</h2>
          <div className="mv-sheet__actions">
            <button type="button" className="mv-sheet__action" onClick={() => pick('photos')}>{t('mobile.compose.pickPhotos')}</button>
            <button type="button" className="mv-sheet__action" onClick={() => pick('files')}>{t('mobile.compose.pickFiles')}</button>
            <button type="button" className="mv-sheet__action" onClick={closeAttach}>{t('common.cancel')}</button>
          </div>
        </Sheet>
      )}
    </section>
  );
}
