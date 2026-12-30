// Contextual Quick Replies (Phase 5).
//
// Suppression reuses the header signals the app already carries on every
// email object (see messageMutations.js's indexEntryFor, which reads the
// same fields off `email` to build the local index) — no second detector,
// no daemon round trip. Tier 1 is deterministic and needs no model; Tier 2
// asks the configured provider for three starters and falls back to Tier 1
// silently on any failure or timeout.

import { htmlToText } from './editorHtml';
import { generate, currentProvider, accountIdsOf, providerForMail } from '../services/aiClient';
import { useMailStore } from '../stores/mailStore';
import { useSettingsStore } from '../stores/settingsStore';
import { t } from '../i18n/index.js';

const LARGE_RECIPIENT_THRESHOLD = 15;

function replyToAddress(replyTo) {
  if (!replyTo) return '';
  if (Array.isArray(replyTo)) return replyTo[0]?.address || '';
  if (typeof replyTo === 'string') return replyTo;
  return replyTo?.address || '';
}

function replyToDiffers(email) {
  const replyAddr = replyToAddress(email?.replyTo).toLowerCase();
  const fromAddr = (email?.from?.address || '').toLowerCase();
  return !!replyAddr && !!fromAddr && replyAddr !== fromAddr;
}

/**
 * Newsletter / automated-mail suppression. Mirrors the `email?.listId ||
 * email?.headers?.['list-id']` fallback `EmailSenderInfo.jsx` already uses —
 * a predicate that only read the bare field would pass a unit test and stay
 * inert on a real header cache entry that only fills the fallback.
 */
export function isAutomatedThread(email) {
  if (!email) return false;
  const listUnsubscribe = email.listUnsubscribe || email.headers?.['list-unsubscribe'];
  const listId = email.listId || email.headers?.['list-id'];
  const precedence = email.precedence || email.headers?.['precedence'];
  const recipientCount = (email.to?.length || 0) + (email.cc?.length || 0);
  return !!listUnsubscribe || !!listId || !!precedence || replyToDiffers(email)
    || recipientCount > LARGE_RECIPIENT_THRESHOLD;
}

/**
 * A thread-stable dismissal key: the root of the References chain when there
 * is one, else In-Reply-To, else the message's own id. A uid is deliberately
 * never used here — it moves on a Graph resync or a folder move, and the
 * dismissal must survive that the same way tags moved off it in the views
 * branch (see tagStore.js's own comment on why uid-keying is unstable).
 */
export function quickReplyThreadKey(email) {
  const refs = String(email?.references || '').trim().split(/\s+/).filter(Boolean);
  return refs[0] || email?.inReplyTo || email?.in_reply_to || email?.messageId || email?.message_id || '';
}

function plainTextOf(email) {
  if (email?.text) return email.text;
  if (email?.html) return htmlToText(email.html);
  return email?.snippet || '';
}

// ponytail: last 3 messages by date, each truncated to 800 chars — bounds
// any AI prompt built from a real thread's back-and-forth instead of
// growing with it. Widen (or summarize older messages instead of dropping
// them) if a long-running thread's Tier 2 starters read as ignoring context.
const MAX_CONTEXT_MESSAGES = 3;
const MAX_MESSAGE_CHARS = 800;

/**
 * Chronological (oldest → newest), bounded, plain-text rendering of a real
 * thread's most recent messages — the multi-message context Tier 2 quick
 * replies and "Summarize thread" both need instead of just the newest
 * message. Works on a single-element array too (EmailViewer's un-threaded
 * case), rendering the same as a plain `plainTextOf`.
 */
export function boundedThreadText(messages) {
  const list = Array.isArray(messages) && messages.length ? messages : [];
  const byDate = [...list].sort((a, b) => new Date(a?.date || 0) - new Date(b?.date || 0));
  return byDate
    .slice(-MAX_CONTEXT_MESSAGES)
    .map(m => `From: ${m?.from?.address || 'unknown'}\n${plainTextOf(m).slice(0, MAX_MESSAGE_CHARS)}`)
    .join('\n---\n');
}

// ponytail: regex heuristics, not NLP — good enough to pick a shape, not to
// understand the email. A model (Tier 2) does better; this is what ships
// with zero setup and no network.
//
// Days, clock times and meeting words in the nine app languages, tried whatever
// the app speaks: mail comes in more languages than that. `\b` is ASCII-only in
// JS, so word edges are spelled out; Chinese, Japanese and Korean have none.
const words = (list, bare) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.join('|')})(?![\\p{L}\\p{N}])|${bare}`, 'iu');
const TIME_RE = words([
  'monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|\\d{1,2}(?::\\d{2})?\\s?(?:am|pm)',
  '(?:mon|diens|donners|frei|sams|sonn)tags?|mittwochs?|morgen|übermorgen|heute|\\d{1,2}(?:[:.]\\d{2})?\\s?uhr',
  'lunes|martes|miércoles|jueves|viernes|sábado|domingo|mañana|hoy',
  'lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|demain|aujourd[\'’]hui|\\d{1,2}\\s?h(?:\\d{2})?',
  'lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica|domani|oggi',
  '(?:segunda|terça|quarta|quinta|sexta)(?:-feira)?|amanhã|hoje',
  '\\d{1,2}:\\d{2}',
], '[月火水木金土日]曜|明日|今日|\\d{1,2}\\s?時|[월화수목금토일]요일|내일|오늘|\\d{1,2}\\s?시|(?:星期|周)[一二三四五六日天]|明天|今天|\\d{1,2}\\s?[点點]');
const TIME_CONTEXT_RE = words([
  'work for you|available|free at|free on|how about|does .* work|meet(?:ing)?|call at|schedule',
  'passt|treffen|termin|besprechung|telefonieren|verfügbar|hast du zeit|haben sie zeit|zeit für',
  'te viene bien|le viene bien|reunión|reunirnos|quedamos|vernos|disponible|llamada|cita',
  'vous convient|te convient|réunion|rendez-vous|se voir|appel',
  'ti va bene|le va bene|riunione|incontro|incontrarci|vederci|disponibile|chiamata|appuntamento',
  'funciona para|reunião|encontro|nos encontrar|disponível|ligação|horário',
], '都合|会議|打ち合わせ|ミーティング|お会い|空いて|회의|미팅|만날|만나|괜찮으|가능하|시간 되|会议|开会|见面|有空|方便');

/** One of the three thread shapes Tier 1 (and the Tier 2 prompt) reasons about. */
export function threadShape(email) {
  const text = `${email?.subject || ''}\n${plainTextOf(email)}`;
  if (TIME_RE.test(text) && TIME_CONTEXT_RE.test(text)) return 'proposedTime';
  if (/[?？]/.test(text)) return 'question';
  return 'request';
}

/**
 * Deterministic starters for a thread shape. Locale-aware: every string is a
 * catalog key. Uses the module-level `t` (current locale is module state,
 * see i18n/index.js) rather than a caller's `useT()` lease — this runs from
 * a plain effect, not render, so there is nothing to subscribe to anyway.
 */
export function tier1Starters(email) {
  const shape = threadShape(email);
  if (shape === 'proposedTime') {
    return [t('ai.quickReply.time.accept'), t('ai.quickReply.time.decline'), t('ai.quickReply.time.propose')];
  }
  if (shape === 'question') {
    return [t('ai.quickReply.question.yes'), t('ai.quickReply.question.no'), t('ai.quickReply.question.checkBack')];
  }
  return [t('ai.quickReply.request.ack')];
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

function parseStarters(text) {
  return String(text || '')
    .split('\n')
    .map(line => line.replace(/^[\s\-*\d.)]+/, '').trim())
    .filter(Boolean)
    .slice(0, 3);
}

/**
 * Tier 2: three provider-generated starters, or `null` when AI features are
 * off, the provider is unavailable, generation fails, or it times out — the
 * caller falls back to `tier1Starters` on any `null`.
 *
 * A non-local (`endpoint`) provider is only ever asked here when the user has
 * already explicitly confirmed a send to it at least once (through
 * `AiContextPreview`, in Settings or in an AI Compose action) — this call is
 * automatic, background, and un-previewed, and the endpoint consent is what
 * keeps "never discover after the fact what left the machine" true for it.
 * Local providers (on-device by construction) need no such gate.
 *
 * `contextMessages`, when given (ThreadView passes its thread's recent
 * messages — see boundedThreadText), is what makes a generated starter beat
 * the deterministic Tier 1 one here: it can answer "yes" to the SECOND email
 * in a back-and-forth, not just the newest in isolation. EmailViewer's
 * un-threaded case omits it and gets the single-message prompt.
 */
export async function tier2Starters(email, { contextMessages } = {}) {
  const settings = useSettingsStore.getState().aiSettings;
  if (!settings?.enabled) return null;
  // Whose mail the prompt carries: this message and the thread context.
  const accountIds = accountIdsOf(
    [email, ...(contextMessages?.length ? contextMessages : [])],
    useMailStore.getState().activeAccountId,
  );
  // Google mail is only ever asked of an on-device provider: a cloud endpoint
  // is swapped for one, or this tier is skipped when there is none.
  const chosen = currentProvider(settings);
  let provider;
  try {
    const resolved = await providerForMail(chosen, accountIds);
    if (resolved.refused) return null;
    provider = resolved.provider;
  } catch {
    return null;
  }
  if (provider.type === 'endpoint' && !settings.endpointConsented) return null;

  const threadText = boundedThreadText(contextMessages?.length ? contextMessages : [email]);
  const prompt = `Suggest exactly 3 very short email reply starters (a few words each), one per line, no numbering, for this email conversation:\n\nSubject: ${email?.subject || ''}\n\n${threadText}`;
  try {
    const text = await withTimeout(generate({ prompt, provider, accountIds, maxTokens: 120 }), 8000);
    const starters = parseStarters(text);
    return starters.length ? starters : null;
  } catch {
    return null;
  }
}
