import { rememberTheme } from '../utils/launchTheme.js';
// The mobile app's state: accounts, the active account's folders, the open folder's message list
// and each account's sync state, over the `mobile.*` RPCs and engine events.
//
// Actions (`act`): read, unread, flag and unflag go to `mobile.actions.apply` at once. A move or a
// delete is deferred on this side: its rows leave the list at once (`list.hide`), an undo toast
// shows for UNDO_MS, and only then is it applied, or sooner when the page is hidden or unloaded,
// the account or folder changes, or the next move or delete comes (one deferred action at a time,
// which may span several folders: a multi-select's, `actMany`;
// a delete in the viewer that opens the next message keeps its own toast).
// Undo forgets it and shows the rows again; nothing reached the engine. A killed app can lose an
// unsent move or delete, which keeps the mail.
//
// Outbox (`outbox`): the rows `mobile.outbox.list` still holds (queued, sending, failed, uncertain),
// re-read on start, on resume, after a send and on every `mobile.send.result`. A failed or
// uncertain send shows a toast once per message and outcome. Store-free of the
// desktop: it imports nothing from src/stores, and reaches the engine only through transport.js
// with literal method and event names (the seam test reads them off this file).
//
// Preferences (`prefs`): the engine's `mobile.prefs.*` over prefs.js defaults (the phone as it
// was), read on start and after an import that applied the desktop's settings; `setPrefs` writes
// and keeps the engine's answer. The theme and palette land on the root element at once.
// `threadMode`: the list asks the engine for conversations (`threads: true`) unless it is flat; a
// change between the two opens the list afresh.
import { create } from 'zustand';
import { daemonCall, listen } from './transport.js';
import { createPageCache, PAGE_SIZE } from './messagePages.js';
import { ALL_INBOXES } from './folders.js';
import { errorCodeOf, errorKey } from './errors.js';
import { oauthSignIn, oauthReauth, oauthSwitchToImap, cancelOAuth } from './oauth.js';
import { PREF_DEFAULTS, readPrefs, applyLook, threadedList, visibleAccounts } from './prefs.js';
import { groupedAccounts } from './accountGroups.js';
import { followAppIcon } from './appIcon.js';
import { loadMobileLocale } from './i18n.js';
import { refreshTags } from './tags.js';
import { refreshFields } from './fields.js';
import { refreshViews } from './views.js';

// The import's own refusals (`mobile.transfer.import`), shown by ImportFromDesktop.
const IMPORT_CODES = ['BAD_PASSWORD', 'PASSWORD_SHORT', 'INVALID'];

export const STORAGE_ACCOUNT = 'mv.mobile.activeAccount';
export const STORAGE_FOLDER = 'mv.mobile.activeFolder';
/** The last searches typed, newest first. Page storage only: they never reach the engine. */
export const STORAGE_RECENT_SEARCHES = 'mv.mobile.recentSearches';
export const RECENT_SEARCHES = 8;
export const INBOX = 'INBOX';
/** How long a move or delete waits for an undo before it is applied. */
export const UNDO_MS = 5000;
/** Most uids one `mobile.actions.apply` takes. */
export const MAX_APPLY = 199;
const HIDES = new Set(['move', 'delete']);
const DROP_REASONS = new Set(['GONE', 'FOLDER_GONE', 'REFUSED']);
/** Data usage near a daily limit (`mobile.usage.warning`), by direction. Literal keys. */
const USAGE_WARNINGS = Object.freeze({
  download: 'transferLimit.usedOfDailyDownload',
  upload: 'transferLimit.usedOfDailyUpload',
});
/** Send outcomes that are news: each to its toast. Literal keys for the catalog tests. */
const SEND_TOASTS = Object.freeze({
  failed: 'mobile.outbox.toast.failed',
  uncertain: 'mobile.outbox.toast.uncertain',
});

// localStorage can be missing or throw (private mode, a locked-down WebView): never fatal.
export function readStorage(key) {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
export function writeStorage(key, value) {
  try {
    if (value == null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch {
    // Remembering the last folder is a convenience; losing it is fine.
  }
}

function savedSearches() {
  try {
    const saved = JSON.parse(readStorage(STORAGE_RECENT_SEARCHES) || '[]');
    return Array.isArray(saved) ? saved.filter((q) => typeof q === 'string' && q.trim()).slice(0, RECENT_SEARCHES) : [];
  } catch {
    return [];
  }
}

function savedFolder(accountId) {
  try {
    const saved = JSON.parse(readStorage(STORAGE_FOLDER) || 'null');
    return saved && saved.accountId === accountId && typeof saved.path === 'string' ? saved.path : null;
  } catch {
    return null;
  }
}

/** The account's unread count for the switcher: its inbox, not Junk or Trash. */
function inboxUnread(folders) {
  const inbox = folders.find((f) => f.path.toUpperCase() === INBOX) || folders.find((f) => f.specialUse === '\\Inbox');
  return inbox ? inbox.unseen || 0 : 0;
}

/** `activeFolder` while All Inboxes is open (folders.js). */
export { ALL_INBOXES };

const isInboxPath = (path) => typeof path === 'string' && path.toUpperCase() === INBOX;

/** The list of `folder`: one row per conversation when `threads` (engine `threads.rs`). */
function listFor(accountId, folder, threads = false, accountIds = null) {
  const extra = threads ? { threads: true } : {};
  let list;
  if (folder === ALL_INBOXES) {
    // A group's inbox (`accountIds`): All Inboxes of the group's accounts only.
    const only = accountIds ? { accountIds } : {};
    list = createPageCache((cursor, limit) =>
      daemonCall('mobile.messages.page', { scope: 'allInboxes', cursor, limit, ...extra, ...only }), PAGE_SIZE, { spansAccounts: true });
  } else {
    list = createPageCache((cursor, limit) =>
      daemonCall('mobile.messages.page', { accountId, folder, cursor, limit, ...extra }), PAGE_SIZE);
  }
  list.threads = threads;
  return list;
}

/** The keys `list` names the rows `uids` of `accountId` by. */
const keysIn = (list, accountId, uids) => uids.map((uid) => list.keyFor(accountId, uid));

export function createMobileStore() {
  let initRun = null;
  let unsubscribers = [];
  let deferred = null; // { id, kind, target, groups: [{ accountId, folder, uids, list }], timer }
  let serial = 0;
  /** `id:outcome` of the send toasts already shown. */
  const toasted = new Set();

  return create((set, get) => {
    const notice = (key, params) => set({ notice: { id: ++serial, key, ...(params ? { params } : {}) } });

    function sendToast(id, outcome) {
      if (!id || !Object.hasOwn(SEND_TOASTS, outcome) || toasted.has(`${id}:${outcome}`)) return;
      toasted.add(`${id}:${outcome}`);
      notice(SEND_TOASTS[outcome]);
    }

    async function loadOutbox() {
      let rows;
      try {
        rows = await daemonCall('mobile.outbox.list');
      } catch {
        return; // the row is a hint: a failed read keeps the last one
      }
      const outbox = Array.isArray(rows) ? rows : [];
      // A row left uncertain by a crash has no event: its toast comes from the list.
      for (const r of outbox) sendToast(r.id, r.state);
      set({ outbox });
    }

    /** The accounts of a group's inbox (`inboxGroup`, desktop's account groups), or null. */
    function groupIds(name, state = get()) {
      if (!name) return null;
      const group = groupedAccounts(visibleAccounts(state.accounts), state.prefs).find((g) => g.name === name);
      return group && group.accounts.length ? group.accounts.map((a) => a.id) : null;
    }

    /** The accounts All Inboxes spans: every shown one, or the open group's. */
    function spanAccounts(state = get()) {
      const ids = groupIds(state.inboxGroup, state);
      const shown = visibleAccounts(state.accounts);
      return ids ? shown.filter((a) => ids.includes(a.id)) : shown;
    }

    /** Whose drafts and reminders the drawer shows: the active account's, every shown one's in All Inboxes. */
    function localScope() {
      const { activeAccountId, activeFolder } = get();
      if (!activeAccountId) return [];
      return activeFolder === ALL_INBOXES ? spanAccounts().map((a) => a.id) : [activeAccountId];
    }

    /** The drafts of `localScope()`, newest first (the drawer's Drafts entry and list). */
    async function loadDrafts() {
      const ids = localScope();
      if (!ids.length) return;
      let rows;
      try {
        rows = await daemonCall('mobile.drafts.list');
      } catch {
        return; // a hint: a failed read keeps the last list
      }
      if (localScope().join() !== ids.join()) return;
      set({ drafts: (Array.isArray(rows) ? rows : []).filter((d) => ids.includes(d.accountId)) });
    }

    /** The follow-up reminders of `localScope()`, soonest first (the drawer's Follow up entry). */
    async function loadFollowUps() {
      const ids = localScope();
      if (!ids.length) return;
      let reply;
      try {
        reply = await daemonCall('mobile.followup.list');
      } catch {
        return; // a hint: a failed read keeps the last list
      }
      if (localScope().join() !== ids.join()) return;
      const items = Array.isArray(reply?.items) ? reply.items : [];
      set({ followUps: items.filter((f) => ids.includes(f.accountId)) });
    }

    function onSendResult(p) {
      if (!p?.id) return;
      if (p.outcome === 'sent') set((s) => ({ outbox: s.outbox.filter((r) => r.id !== p.id) }));
      sendToast(p.id, p.outcome);
      loadOutbox();
    }

    /** The open list, when it shows `folder` of `accountId` (All Inboxes shows every inbox). */
    function listOf(accountId, folder) {
      const s = get();
      if (!s.list) return null;
      if (s.activeFolder === ALL_INBOXES) {
        return isInboxPath(folder) && spanAccounts(s).some((a) => a.id === accountId) ? s.list : null;
      }
      return s.activeAccountId === accountId && s.activeFolder === folder ? s.list : null;
    }

    // Bumped by every read: an older reply (another account, or before All Inboxes opened) is dropped.
    let pendingRead = 0;

    /** The waiting-actions chip: the active account's count, or every account's in All Inboxes. */
    async function loadPending() {
      const { activeAccountId, activeFolder } = get();
      if (!activeAccountId) return;
      const ids = activeFolder === ALL_INBOXES ? spanAccounts().map((a) => a.id) : [activeAccountId];
      const read = ++pendingRead;
      try {
        const replies = await Promise.all(ids.map((accountId) => daemonCall('mobile.actions.pending', { accountId })));
        const count = replies.reduce((n, r) => n + (Array.isArray(r?.pending) ? r.pending.length : 0), 0);
        if (read === pendingRead) set({ pending: count });
      } catch {
        // The chip is a hint: a failed read keeps the last count.
      }
    }

    /** Applies an action in chunks of MAX_APPLY uids. */
    async function send({ accountId, folder, uids, kind, target, list }) {
      const skipped = [];
      let failed = false;
      for (let i = 0; i < uids.length; i += MAX_APPLY) {
        try {
          const reply = await daemonCall('mobile.actions.apply', {
            accountId, folder, uids: uids.slice(i, i + MAX_APPLY), kind, ...(target ? { target } : {}),
          });
          if (Array.isArray(reply?.skipped)) skipped.push(...reply.skipped);
        } catch {
          failed = true;
          break;
        }
      }
      const hides = HIDES.has(kind);
      // The engine has hidden what it applied and has no row for what it skipped (no
      // `mobile.folder.changed` comes for those): reload the pages, then let the hidden rows go.
      // After a failure the reload brings back whatever was not applied.
      if (list && (hides || skipped.length || failed)) {
        list.invalidate();
        if (hides) list.unhide(keysIn(list, accountId, uids));
      }
      if (failed) notice('mobile.actions.failed');
      loadPending();
      return { ok: !failed, skipped };
    }

    /** Applies each group of a deferred action (or of a bulk one): `{ ok, skipped }` over all of them. */
    async function sendGroups(kind, target, groups) {
      const replies = await Promise.all(groups.map((g) => send({ ...g, kind, target })));
      return { ok: replies.every((r) => r.ok), skipped: replies.flatMap((r) => r.skipped) };
    }

    /** Applies the deferred move or delete now, if there is one. */
    function flush() {
      const d = deferred;
      if (!d) return Promise.resolve();
      deferred = null;
      clearTimeout(d.timer);
      if (get().undo?.id === d.id) set({ undo: null });
      return sendGroups(d.kind, d.target, d.groups);
    }

    let copiesKept = 0;
    function onActionResult(p) {
      if (!p) return;
      if (p.outcome === 'dropped') notice(DROP_REASONS.has(p.reason) ? `mobile.actions.dropped.${p.reason}` : 'mobile.actions.failed');
      // One delete everywhere settles as an action per folder: their count is told as one.
      else if (p.copiesKept) notice('list.copiesKept', { count: (copiesKept += p.copiesKept) });
      loadPending().then(() => { if (!get().pending) copiesKept = 0; });
    }

    async function loadFolders(accountId) {
      const { folders } = await daemonCall('mobile.folders.list', { accountId });
      set((s) => ({
        unread: s.accounts.some((a) => a.id === accountId) ? { ...s.unread, [accountId]: inboxUnread(folders) } : s.unread,
        ...(s.activeAccountId === accountId ? { folders } : {}),
      }));
      return folders;
    }

    // Folder counts are a badge: a failed read keeps the old one.
    const loadFoldersQuietly = (accountId) => loadFolders(accountId).catch(() => undefined);

    /** Opens `folder` of `accountId`: a fresh list, remembered for the next launch. */
    function open(accountId, folder, group = null) {
      flush();
      const spanned = get().activeFolder === ALL_INBOXES;
      const inboxGroup = folder === ALL_INBOXES ? group : null;
      const list = listFor(accountId, folder, threadedList(get().prefs), groupIds(inboxGroup));
      set({ activeAccountId: accountId, activeFolder: folder, inboxGroup, list, listGen: null });
      writeStorage(STORAGE_ACCOUNT, accountId);
      writeStorage(STORAGE_FOLDER, JSON.stringify({ accountId, path: folder }));
      // Into or out of All Inboxes the chip counts other accounts, and so do Drafts and Follow up.
      loadPending();
      if (spanned !== (folder === ALL_INBOXES)) {
        loadDrafts();
        loadFollowUps();
      }
      return list;
    }

    /** The preferences changed: a list of the other kind (conversations or messages) opens afresh. */
    function followPrefs(prefs) {
      const { list, activeAccountId, activeFolder } = get();
      if (list && activeAccountId && activeFolder && list.threads !== threadedList(prefs)) open(activeAccountId, activeFolder, get().inboxGroup);
    }

    /** `launch`: the app's first open; it syncs only under `refreshOnLaunch`. */
    async function activate(accountId, folder, launch = false) {
      flush();
      set({ activeAccountId: accountId, folders: [], pending: 0, drafts: [], followUps: [] });
      loadPending();
      loadDrafts();
      loadFollowUps();
      let folders = [];
      try {
        folders = await loadFolders(accountId);
      } catch {
        // No folder list yet (a new account before its first sync): INBOX is always there.
      }
      if (get().activeAccountId !== accountId) return; // another switch won
      const spans = folder === ALL_INBOXES && get().accounts.length >= 2;
      const wanted = spans || (folder && folders.some((f) => f.path === folder && !f.noselect)) ? folder : INBOX;
      open(accountId, wanted);
      set({ status: 'ready' });
      if (!get().autoSync) return;
      // New mail live on the account now in front (the engine stops the previous one's listener).
      get().appState();
      if (launch && get().prefs.refreshOnLaunch === false) return;
      await get().refresh();
    }

    function onFolderChanged(p) {
      if (!p || !p.accountId) return;
      const s = get();
      if (s.list && s.activeFolder === ALL_INBOXES) {
        // Measured against that inbox's own generation: one the pages already hold does not reload.
        if (isInboxPath(p.folder) && spanAccounts(s).some((a) => a.id === p.accountId)) s.list.invalidate(p.listGen, undefined, p.accountId);
      } else if (p.accountId === s.activeAccountId && p.folder === s.activeFolder && s.list) {
        if (s.list.invalidate(p.listGen)) set({ listGen: s.list.listGen });
      }
      loadFoldersQuietly(p.accountId);
    }

    /** A newly added account: listed, then opened at its inbox. */
    async function adopt(account) {
      set((s) => ({ accounts: [...s.accounts.filter((a) => a.id !== account.id), account], unread: { ...s.unread, [account.id]: 0 } }));
      await activate(account.id, INBOX);
    }

    function subscribe() {
      const on = [
        ['mobile.folder.changed', () => listen('mobile.folder.changed', onFolderChanged)],
        ['mobile.folders.changed', () => listen('mobile.folders.changed', (p) => p?.accountId && loadFoldersQuietly(p.accountId))],
        ['mobile.sync.state', () => listen('mobile.sync.state', (p) => {
          if (!p?.accountId) return;
          set((s) => ({
            syncState: { ...s.syncState, [p.accountId]: { state: p.state, code: p.code ?? null, at: Date.now() } },
            // A lapsed provider sign-in parks the account, and a refused password holds it: the
            // banner and the switcher say so now. A pass that ends well lifts the hold.
            accounts: s.accounts.map((a) => {
              if (a.id !== p.accountId) return a;
              if (p.code === 'NEEDS_AUTH') return { ...a, needsAuth: true };
              if (p.held === true && !a.authRefused) return { ...a, authRefused: true };
              if (p.state === 'idle' && a.authRefused) return { ...a, authRefused: false };
              return a;
            }),
          }));
        })],
        // Results sent before this subscribed are lost: the chip is re-read on start and resume.
        ['mobile.action.result', () => listen('mobile.action.result', onActionResult)],
        ['mobile.send.result', () => listen('mobile.send.result', onSendResult)],
        ['mobile.followup.due', () => listen('mobile.followup.due', () => loadFollowUps())],
        // Settings > Data usage, "Warn when nearing daily limit": once a day per account.
        ['mobile.usage.warning', () => listen('mobile.usage.warning', (p) => {
          if (!p || !Object.hasOwn(USAGE_WARNINGS, p.direction)) return;
          const email = get().accounts.find((a) => a.id === p.accountId)?.email || '';
          notice(USAGE_WARNINGS[p.direction], { email, pct: p.percent });
        })],
      ];
      for (const [name, subscribeOne] of on) {
        try {
          unsubscribers.push(subscribeOne());
        } catch (err) {
          // No event bridge (plain browser dev): the list still works, it just will not go live.
          console.warn(`[mobile] cannot listen to ${name}`, err?.message || err);
        }
      }
      // Leaving the app sends the deferred action; coming back re-reads the queue.
      if (typeof document !== 'undefined' && typeof window !== 'undefined') {
        const onVisibility = () => {
          if (document.visibilityState === 'hidden') flush();
          else {
            loadPending();
            loadOutbox();
            loadFollowUps();
          }
        };
        const onPageHide = () => { flush(); };
        document.addEventListener('visibilitychange', onVisibility);
        window.addEventListener('pagehide', onPageHide);
        unsubscribers.push(() => {
          document.removeEventListener('visibilitychange', onVisibility);
          window.removeEventListener('pagehide', onPageHide);
        });
      }
    }

    return {
      status: 'loading', // 'loading' | 'ready' | 'noAccount' | 'failed'
      accounts: [],
      activeAccountId: null,
      folders: [],
      activeFolder: null,
      syncState: {}, // accountId -> { state: 'idle'|'syncing'|'error', code, at: ms of the report }
      unread: {}, // accountId -> inbox unseen
      list: null, // the open folder's page cache
      listGen: null,
      autoSync: true, // false under the perf probe: no sync pass during a measurement
      pending: 0, // the active account's actions still to reach the server (every account's in All Inboxes)
      undo: null, // the deferred move or delete's toast: { id, kind, count, target }
      undone: null, // the id of the last deferred action Undo took back
      notice: null, // a one-line toast: { id, key }
      inboxGroup: null, // the desktop account group whose inbox All Inboxes shows, or null
      outbox: [], // unsent messages: [{ id, accountId, subject, state, lastError, scheduledMs, notBeforeMs }]
      recentSearches: savedSearches(),
      drafts: [], // the active account's drafts (every shown account's in All Inboxes): [{ id, accountId, to, subject, updatedMs }]
      followUps: [], // the active account's reminders (every shown account's in All Inboxes): [{ id, accountId, subject, recipients, sentAt, remindAt, state, folder, uid, seen }]
      premium: { premium: false, source: null, expiresMs: null }, // the engine's Premium answer (premium.js keeps it current)
      premiumLost: null, // 'DEVICE_REPLACED' once the account gave this phone's place to another device
      premiumLapsed: false, // Premium was on in this session and has ended
      paywall: null, // the paywall layer: { feature } while open, else null
      reauthState: null, // the last "Sign in again": { accountId, busy, code } (code null when fine)
      prefs: PREF_DEFAULTS, // the engine's preferences (prefs.js), defaults until read
      undoSend: null, // a send held for `sendDelay`: { id, accountId, fields, until } while it can be undone
      reopenDraft: null, // an undone send, back as a draft for compose to open: { accountId, draftId }

      /**
       * Applies `kind` (seen|unseen|flag|unflag|move|delete) to `uids` of `folder`. A move or
       * delete is deferred (see the top of this file); resolves once anything it sent is applied.
       * An immediate kind resolves to `{ok, skipped}` (ok false when an apply call failed).
       */
      act(kind, { accountId, folder, uids, target } = {}) {
        if (!accountId || !folder || !Array.isArray(uids) || uids.length === 0) return Promise.resolve();
        if (!HIDES.has(kind)) return send({ accountId, folder, uids, kind, list: listOf(accountId, folder) });
        return get().actMany(kind, [{ accountId, folder, uids }], { target });
      },

      /**
       * `act` over several places at once (a multi-select spanning folders or accounts): `groups` is
       * `[{ accountId, folder, uids }]`. Reads and flags go at once, one apply per group, resolving
       * `{ ok, skipped }` over all. A move or delete is one deferred action with one undo toast
       * counting every uid, applied group by group when it runs out.
       */
      actMany(kind, groups, { target } = {}) {
        const valid = (groups || []).filter((g) => g && g.accountId && g.folder && Array.isArray(g.uids) && g.uids.length);
        if (!valid.length) return Promise.resolve();
        const placed = valid.map((g) => ({ ...g, uids: [...g.uids], list: listOf(g.accountId, g.folder) }));
        if (!HIDES.has(kind)) return sendGroups(kind, undefined, placed);
        const before = flush();
        for (const g of placed) g.list?.hide(keysIn(g.list, g.accountId, g.uids));
        const id = ++serial;
        const timer = setTimeout(() => { if (deferred?.id === id) flush(); }, UNDO_MS);
        deferred = { id, kind, target, groups: placed, timer };
        set({ undo: { id, kind, count: placed.reduce((n, g) => n + g.uids.length, 0), target: target ?? null } });
        return before;
      },

      /** Reads the preferences; a failed read keeps what the page has. */
      async loadPrefs() {
        try {
          const prefs = readPrefs(await daemonCall('mobile.prefs.get'));
          set({ prefs });
          applyLook(prefs);
          if (typeof document !== 'undefined') rememberTheme(prefs.theme);
          followPrefs(prefs);
          followAppIcon(prefs);
          return prefs;
        } catch {
          return get().prefs;
        }
      },

      /** Writes `patch` to the preferences; resolves true once stored. A refusal keeps the old ones. */
      async setPrefs(patch) {
        try {
          const prefs = readPrefs(await daemonCall('mobile.prefs.set', patch));
          set({ prefs });
          applyLook(prefs);
          if (typeof document !== 'undefined') rememberTheme(prefs.theme);
          followPrefs(prefs);
          followAppIcon(prefs);
          return true;
        } catch {
          return false;
        }
      },

      /**
       * A send held back for `sendDelay` (undo send): the toast offers Undo until `untilMs`, the
       * time the message is due (the `sendAtMs` it was sent with). `fields` are what was sent, so
       * an undo puts them back as a draft.
       */
      offerUndoSend(id, accountId, fields, untilMs) {
        set({ undoSend: { id, accountId, fields, until: untilMs } });
        setTimeout(() => {
          if (get().undoSend?.id === id) set({ undoSend: null });
        }, Math.max(0, untilMs - Date.now()));
      },

      /**
       * Undo send: the held message leaves the outbox and comes back as a draft that compose
       * opens. The draft is saved first: without it the message would be lost, so a failed save
       * keeps the message (it is sent) and says so. Only a message still waiting is taken back
       * (`mobile.outbox.undo`); one already sent, being sent or of unknown fate stays, the toast
       * says it went, and the draft saved for it goes. False when nothing was undone.
       */
      async undoSendNow() {
        const u = get().undoSend;
        if (!u) return false;
        set({ undoSend: null });
        let draftId = null;
        try {
          ({ id: draftId } = await daemonCall('mobile.drafts.save', { accountId: u.accountId, ...u.fields }));
        } catch {
          draftId = null;
        }
        if (!draftId) {
          notice('mobile.undoSend.saveFailed');
          return false;
        }
        let undone = false;
        try {
          ({ undone } = await daemonCall('mobile.outbox.undo', { id: u.id }));
        } catch {
          undone = false;
        }
        loadOutbox();
        if (!undone) {
          // Already on its way: the draft would be a second copy.
          daemonCall('mobile.drafts.delete', { id: draftId }).catch(() => {});
          notice('mobile.undoSend.tooLate');
          return false;
        }
        set({ reopenDraft: { accountId: u.accountId, draftId } });
        loadDrafts();
        return true;
      },

      /** Compose opened the undone send's draft. */
      clearReopenDraft() {
        set({ reopenDraft: null });
      },

      /** Re-reads the accounts (after a rename, or hiding or showing one in Settings). */
      async reloadAccounts() {
        try {
          const { accounts } = await daemonCall('mobile.accounts.list');
          set({ accounts });
        } catch {
          // The list stays as it was.
        }
      },

      /** Marks a message read (the viewer calls it as `markAsReadMode` says). */
      markSeen(accountId, folder, row) {
        if (!row || row.seen) return Promise.resolve();
        return get().act('seen', { accountId, folder, uids: [row.uid] });
      },

      /** Drops the deferred action `id` and shows its rows again. False when it already went. */
      undoDeferred(id) {
        const d = deferred;
        if (!d || d.id !== id) return false;
        deferred = null;
        clearTimeout(d.timer);
        for (const g of d.groups) g.list?.unhide(keysIn(g.list, g.accountId, g.uids));
        // `undone`: which deferred action was taken back (a saved view puts its rows back, ViewResults.jsx).
        set({ undo: null, undone: id });
        return true;
      },

      /**
       * Where `row` lives: its own account and folder in All Inboxes, else the open list's. Every
       * action on a row and every open goes there.
       */
      placeOf(row) {
        if (row?.accountId && row.folder) return { accountId: row.accountId, folder: row.folder };
        const { activeAccountId: accountId, activeFolder: folder } = get();
        return { accountId, folder };
      },

      /** The open list, when it holds `folder` of `accountId`'s rows; else null. */
      listShowing: listOf,

      flush,
      loadPending,
      loadOutbox,
      loadDrafts,
      loadFollowUps,

      /** Ends a follow-up reminder. False when the engine refused. */
      async dismissFollowUp(id) {
        try {
          await daemonCall('mobile.followup.dismiss', { id });
          set((s) => ({ followUps: s.followUps.filter((f) => f.id !== id) }));
          return true;
        } catch {
          notice('mobile.followUp.dismissFailed');
          return false;
        } finally {
          loadFollowUps();
        }
      },

      /** The user opened a reminder's Sent copy: it stays listed, and is never posted after. */
      followUpSeen(id) {
        set((s) => ({ followUps: s.followUps.map((f) => (f.id === id ? { ...f, seen: true } : f)) }));
        daemonCall('mobile.followup.seen', { id }).catch(() => {});
      },

      /** Takes the engine's Premium answer `{ premium, source, expiresMs }`; a lapse is remembered. */
      setPremium(next) {
        const on = next?.premium === true;
        set((s) => ({
          // `web`: the website account's plan (who, plan, renewal), while one is signed in here.
          premium: {
            premium: on, source: on ? next.source ?? null : null, expiresMs: on ? next.expiresMs ?? null : null,
            ...(next?.web && typeof next.web === 'object' ? { web: next.web } : {}),
          },
          premiumLost: on ? null : s.premiumLost,
          premiumLapsed: on ? false : s.premiumLapsed || s.premium.premium,
        }));
      },

      setPremiumLost(code) {
        set({ premiumLost: code ?? null });
      },

      /** Opens the paywall; `feature` (scheduledSend | followUp | trackerBlocking) is highlighted. */
      openPaywall(feature = null) {
        set({ paywall: { feature } });
      },

      closePaywall() {
        set({ paywall: null });
      },

      /** Remembers a search (newest first, one per text, the last RECENT_SEARCHES kept). */
      addRecentSearch(query) {
        const q = String(query ?? '').trim();
        if (!q) return;
        const next = [q, ...get().recentSearches.filter((r) => r.toLowerCase() !== q.toLowerCase())].slice(0, RECENT_SEARCHES);
        writeStorage(STORAGE_RECENT_SEARCHES, JSON.stringify(next));
        set({ recentSearches: next });
      },

      clearRecentSearches() {
        writeStorage(STORAGE_RECENT_SEARCHES, null);
        set({ recentSearches: [] });
      },

      /** Deletes a draft (and the files only it held). False when the engine refused. */
      async deleteDraft(id) {
        try {
          await daemonCall('mobile.drafts.delete', { id });
          set((s) => ({ drafts: s.drafts.filter((d) => d.id !== id) }));
          return true;
        } catch {
          notice('mobile.drafts.deleteFailed');
          return false;
        } finally {
          loadDrafts();
        }
      },

      /** Sends a failed or uncertain message again. False when the engine refused. */
      async retryOutbox(id) {
        try {
          await daemonCall('mobile.outbox.retry', { id });
          // A new attempt that fails again is news again.
          toasted.delete(`${id}:failed`);
          toasted.delete(`${id}:uncertain`);
          set((s) => ({ outbox: s.outbox.map((r) => (r.id === id ? { ...r, state: 'queued' } : r)) }));
          return true;
        } catch {
          notice('mobile.outbox.actionFailed');
          return false;
        } finally {
          loadOutbox();
        }
      },

      /**
       * Moves a scheduled message to `sendAtMs`. False when the engine refused: past 5 minutes
       * without Premium, past a day, or no longer waiting (it went meanwhile).
       */
      async rescheduleOutbox(id, sendAtMs) {
        try {
          await daemonCall('mobile.outbox.reschedule', { id, sendAtMs });
          set((s) => ({ outbox: s.outbox.map((r) => (r.id === id ? { ...r, scheduledMs: sendAtMs, notBeforeMs: sendAtMs } : r)) }));
          return true;
        } catch (err) {
          const code = err?.code;
          notice(code === 'PREMIUM_REQUIRED' || code === 'SCHEDULE_TOO_FAR' ? errorKey(code) : 'mobile.outbox.actionFailed');
          return false;
        } finally {
          loadOutbox();
        }
      },

      /** Drops an unsent message. False when the engine refused (it is being sent). */
      async discardOutbox(id) {
        try {
          await daemonCall('mobile.outbox.discard', { id });
          set((s) => ({ outbox: s.outbox.filter((r) => r.id !== id) }));
          return true;
        } catch {
          notice('mobile.outbox.actionFailed');
          return false;
        } finally {
          loadOutbox();
        }
      },

      dismissNotice(id) {
        if (get().notice?.id === id) set({ notice: null });
      },

      /** Shows a one-line notice (a catalog key), as a dropped action does. */
      showNotice(key) {
        notice(key);
      },

      /**
       * Loads accounts and opens the remembered (or first) account's folder, then refreshes it
       * (unless `sync` is false). Safe to call twice.
       */
      init({ sync = true } = {}) {
        if (initRun) return initRun;
        set({ autoSync: sync });
        subscribe();
        initRun = (async () => {
          let accounts;
          try {
            ({ accounts } = await daemonCall('mobile.accounts.list'));
          } catch (err) {
            initRun = null; // a retry may succeed
            for (const off of unsubscribers) off();
            unsubscribers = [];
            set({ status: 'failed' });
            throw err;
          }
          set({ accounts });
          loadOutbox();
          // Before the first list: it asks for conversations or messages as the preference says.
          await get().loadPrefs();
          if (!accounts.length) {
            set({ status: 'noAccount', list: null });
            return;
          }
          const saved = readStorage(STORAGE_ACCOUNT);
          // A hidden account opens only when it was the one open last (it is still an account).
          const active = accounts.find((a) => a.id === saved) || accounts.find((a) => !a.hidden) || accounts[0];
          for (const a of accounts) if (a.id !== active.id) loadFoldersQuietly(a.id);
          await activate(active.id, savedFolder(active.id), true);
        })();
        return initRun;
      },

      /** Adds an account (the engine signs in first) and opens it. Never keeps the password. */
      async addAccount(form) {
        let reply;
        try {
          reply = await daemonCall('mobile.accounts.add', form.kind === 'jmap' ? {
            kind: 'jmap',
            email: form.email,
            password: form.password,
            ...(form.jmapUrl ? { jmapUrl: form.jmapUrl } : {}),
            ...(form.displayName ? { displayName: form.displayName } : {}),
          } : {
            email: form.email,
            password: form.password,
            imapHost: form.imapHost,
            imapPort: form.imapPort,
            security: form.security,
            smtpHost: form.smtpHost,
            smtpPort: form.smtpPort,
            smtpSecurity: form.smtpSecurity,
            ...(form.displayName ? { displayName: form.displayName } : {}),
          });
        } catch (err) {
          return { ok: false, code: errorCodeOf(err?.code) };
        }
        if (!reply?.ok) {
          const code = errorCodeOf(reply?.code);
          // A JMAP server on another domain: the form asks before the password goes there.
          if (code === 'CONFIRM_HOST') return { ok: false, code, host: reply.host, jmapUrl: reply.jmapUrl };
          // Outlook.com with IMAP turned off: Add account shows how to turn it on.
          return reply?.imapDisabled ? { ok: false, code, imapDisabled: true } : { ok: false, code };
        }
        await adopt(reply.account);
        return { ok: true };
      },

      /**
       * "Import from computer": the engine opens the set-up code's `frames` with `password` and
       * stores its accounts (`mobile.transfer.import`, no sign-in). Answers `{ ok: true, imported,
       * existing, skipped }` or `{ ok: false, code }` (`BAD_PASSWORD`, `PASSWORD_SHORT`, `INVALID`,
       * else an accounts code or `INTERNAL`). The accounts are listed again at once, new ones and
       * ones already here alike (both take the desktop's order and colors); the open one stays
       * until `openImported`, so the result screen is not replaced under the user.
       * Never keeps the password.
       */
      async importFromDesktop({ frames, password }) {
        let reply;
        try {
          reply = await daemonCall('mobile.transfer.import', { frames, password });
        } catch (err) {
          return { ok: false, code: errorCodeOf(err?.code) };
        }
        if (!reply?.ok) {
          const code = IMPORT_CODES.includes(reply?.code) ? reply.code : errorCodeOf(reply?.code);
          return { ok: false, code };
        }
        const result = {
          ok: true,
          imported: Array.isArray(reply.imported) ? reply.imported : [],
          existing: Array.isArray(reply.existing) ? reply.existing : [],
          skipped: Array.isArray(reply.skipped) ? reply.skipped.map((s) => ({ email: s?.email, reason: s?.reason })) : [],
          settingsApplied: reply.settingsApplied === true,
        };
        // The desktop's tags came along: the labels and the rows' chips are asked for again.
        if (reply.tags) refreshTags();
        // And its custom fields: every list and value is asked for again.
        if (reply.fields) refreshFields();
        // And its saved views.
        if (reply.views) refreshViews();
        // The desktop's settings took effect: the page follows them now, not at the next launch.
        if (result.settingsApplied) {
          await get().loadPrefs();
          try {
            const { language } = await daemonCall('mobile.settings.get');
            if (language) await loadMobileLocale(undefined, language);
          } catch {
            // The language follows at the next launch.
          }
        }
        if (result.imported.length || result.existing.length) {
          try {
            const { accounts } = await daemonCall('mobile.accounts.list');
            const known = new Set(get().accounts.map((a) => a.id));
            set((s) => ({
              accounts,
              unread: Object.fromEntries(accounts.map((a) => [a.id, s.unread[a.id] ?? 0])),
            }));
            for (const a of accounts) if (!known.has(a.id)) loadFoldersQuietly(a.id);
          } catch {
            // Stored all the same: the next launch lists them.
          }
        }
        return result;
      },

      /** Opens the first of the imported addresses, as an added account is opened. */
      async openImported(imported) {
        const first = Array.isArray(imported) && imported.length
          ? get().accounts.find((a) => a.email?.toLowerCase() === String(imported[0]).toLowerCase())
          : null;
        if (first) await activate(first.id, INBOX);
      },

      /**
       * Adds an account through the provider's sign-in sheet (`google` | `microsoft`, oauth.js)
       * and opens it. `{ok}` or `{ok: false, code}`; `CANCELLED` when the user closed the sheet.
       */
      /** Ends the running sign-in or reauth (the in-app Cancel); its call then answers `CANCELLED`. */
      cancelSignIn() {
        cancelOAuth();
      },

      async signIn(provider) {
        const result = await oauthSignIn(provider);
        if (!result.ok) return result;
        await adopt(result.account);
        return { ok: true };
      },

      /**
       * The user's Retry on an account whose password the server refused: the engine tries it
       * exactly once (`mobile.accounts.retrySignIn`); its pass's end says how it went.
       */
      async retrySignIn(accountId) {
        try {
          await daemonCall('mobile.accounts.retrySignIn', { accountId });
          return { ok: true };
        } catch (err) {
          return { ok: false, code: errorCodeOf(err?.code) };
        }
      },

      /**
       * Signs a parked (`needsAuth`) account in again. On success the row is replaced, its sync
       * error cleared, and the open account syncs.
       */
      async reauth(accountId) {
        // One run, whichever control started it: the banner and the switcher both read this.
        if (get().reauthState?.busy) return { ok: false, code: 'SIGNIN_BUSY' };
        set({ reauthState: { accountId, busy: true, code: null } });
        const result = await oauthReauth(accountId);
        // A cancel is the user's own choice and says nothing; any other failure stays on show.
        const code = result.ok || result.code === 'CANCELLED' ? null : result.code;
        set({ reauthState: { accountId, busy: false, code } });
        if (!result.ok) return result;
        const account = { ...result.account, needsAuth: false };
        set((s) => {
          const { [accountId]: _state, ...syncState } = s.syncState;
          return { accounts: s.accounts.map((a) => (a.id === accountId ? { ...a, ...account } : a)), syncState };
        });
        if (get().activeAccountId === accountId) {
          // A parked account's live listener ended; signed in again, it listens again.
          if (get().autoSync) get().appState();
          await get().refresh();
        }
        return { ok: true };
      },

      /**
       * Moves a Microsoft account from Graph to IMAP (the Graph to IMAP banner). On success the
       * row is replaced and the open account lists its mail again over IMAP.
       */
      async switchToImap(accountId) {
        const result = await oauthSwitchToImap(accountId);
        if (!result.ok) return result;
        set((s) => {
          const { [accountId]: _state, ...syncState } = s.syncState;
          return { accounts: s.accounts.map((a) => (a.id === accountId ? { ...a, ...result.account } : a)), syncState };
        });
        if (get().activeAccountId === accountId) await get().refresh();
        return { ok: true };
      },

      // Removal is sign-out: the engine deletes the account's tokens and always revokes a grant of
      // MailVault's own Google client at Google (Settings says so when `mobile.accounts.revocable`).
      async removeAccount(id) {
        // A waiting action's groups of the account being removed are dropped unsent: nothing can
        // apply them. The other accounts' groups stay in the same action, with its timer and its
        // undo toast (now counting what is left); it is cleared only when no group remains.
        const own = deferred ? deferred.groups.filter((g) => g.accountId === id) : [];
        if (own.length) {
          const left = deferred.groups.filter((g) => g.accountId !== id);
          if (left.length) {
            deferred.groups = left;
            const waiting = deferred;
            if (get().undo?.id === waiting.id) {
              set((s) => ({ undo: { ...s.undo, count: left.reduce((n, g) => n + g.uids.length, 0) } }));
            }
          } else {
            clearTimeout(deferred.timer);
            if (get().undo?.id === deferred.id) set({ undo: null });
            deferred = null;
          }
        }
        try {
          await daemonCall('mobile.accounts.remove', { accountId: id });
        } catch (err) {
          // The account stays: its dropped groups' rows come back, and the switcher keeps asking.
          for (const g of own) g.list?.unhide(keysIn(g.list, g.accountId, g.uids));
          notice('mobile.switcher.removeFailed');
          throw err;
        }
        const { accounts, activeAccountId, activeFolder, list } = get();
        const spans = activeFolder === ALL_INBOXES;
        const at = accounts.findIndex((a) => a.id === id);
        const rest = accounts.filter((a) => a.id !== id);
        set((s) => {
          const { [id]: _gone, ...unread } = s.unread;
          const { [id]: _state, ...syncState } = s.syncState;
          return { accounts: rest, unread, syncState };
        });
        // Its tags, fields and views went with it (the engine's lists change): read them again.
        refreshTags();
        refreshFields(id);
        refreshViews();
        if (activeAccountId !== id) {
          // All Inboxes loses that account's mail; with one account left it is that account's inbox.
          if (spans && rest.length < 2) open(activeAccountId, INBOX);
          else if (spans) {
            list?.invalidate();
            loadPending();
          }
          // The accounts on screen changed: the engine listens on those left.
          if (spans && get().autoSync) get().appState();
          return;
        }
        if (!rest.length) {
          writeStorage(STORAGE_ACCOUNT, null);
          writeStorage(STORAGE_FOLDER, null);
          set({ status: 'noAccount', activeAccountId: null, activeFolder: null, folders: [], list: null, listGen: null });
          get().appState();
          return;
        }
        // The next account in the list, or the one before when the last was removed.
        const next = rest[Math.min(at, rest.length - 1)];
        await activate(next.id, spans ? ALL_INBOXES : INBOX);
      },

      /** Picks an account in the switcher: that account's own folder, never All Inboxes. */
      async selectAccount(id) {
        if (!get().accounts.some((a) => a.id === id)) return;
        const saved = savedFolder(id);
        await activate(id, saved === ALL_INBOXES ? INBOX : saved);
      },

      /**
       * Opens a desktop account group's inbox (desktop's sidebar group row): All Inboxes of the
       * group's accounts, with an account of the group in front for compose.
       */
      async selectGroup(name) {
        const ids = groupIds(name);
        if (!ids) return;
        const { activeAccountId, activeFolder, inboxGroup } = get();
        const front = ids.includes(activeAccountId) ? activeAccountId : ids[0];
        if (activeFolder !== ALL_INBOXES || inboxGroup !== name || front !== activeAccountId) {
          if (front !== activeAccountId) set({ activeAccountId: front, folders: [] });
          open(front, ALL_INBOXES, name);
          if (front !== activeAccountId) loadFoldersQuietly(front);
          if (get().autoSync) get().appState();
        }
        await get().refresh();
      },

      /** Opens All Inboxes (two or more accounts), with the account in front kept for compose. */
      async selectAllInboxes() {
        const { activeAccountId, activeFolder, accounts, inboxGroup } = get();
        if (!activeAccountId || accounts.length < 2) return;
        if (activeFolder !== ALL_INBOXES || inboxGroup) {
          open(activeAccountId, ALL_INBOXES);
          // Every account's inbox is on screen now: each listens for new mail.
          if (get().autoSync) get().appState();
        }
        await get().refresh();
      },

      /**
       * Opens `folder` of `accountId` (a notification tap): the account in front, then the folder,
       * INBOX when the account has no such folder. Resolves once the list is the new one.
       */
      async openAt(accountId, folder) {
        if (!get().accounts.some((a) => a.id === accountId)) return false;
        if (get().activeAccountId !== accountId) await activate(accountId, folder);
        else await get().selectFolder(folder);
        return get().activeAccountId === accountId;
      },

      async selectFolder(path) {
        const { activeAccountId, activeFolder } = get();
        if (!activeAccountId) return;
        if (path !== activeFolder) {
          open(activeAccountId, path);
          // Out of All Inboxes: only this account's inbox listens again.
          if (activeFolder === ALL_INBOXES && get().autoSync) get().appState();
        }
        await get().refresh();
      },

      /**
       * Tells the engine whether the page is in front and on which account, so it listens for new
       * mail on that account's INBOX while the app is open (and on nothing in the background).
       * All Inboxes shows every account's INBOX, so every account is named (`shownAccountIds`):
       * each listens, and none notifies mail that was on screen once the app leaves.
       * Sent on every visibility change (`resumed` when visible again), account switch and change
       * into or out of All Inboxes; a failure is left to the next one.
       */
      async appState(foreground = isForeground(), resumed = false) {
        const { activeAccountId: accountId, activeFolder } = get();
        const params = accountId ? { foreground, accountId } : { foreground };
        if (accountId && activeFolder === ALL_INBOXES) params.shownAccountIds = spanAccounts().map((a) => a.id);
        // Back in the front after being away: the engine replaces a listener whose connection may
        // have died silently meanwhile (a network change, a carrier NAT timeout).
        if (foreground && resumed) params.resumed = true;
        try {
          await daemonCall('mobile.app.state', params);
        } catch {
          // Nothing to show: the list still refreshes by hand and on the next foreground.
        }
      },

      /**
       * Syncs the open folder. A refresh without a folder is the engine's folder list plus INBOX,
       * so the inbox gets that form (the folder list stays fresh) and any other folder is named.
       */
      async refresh() {
        const { activeAccountId: accountId, activeFolder: folder } = get();
        if (!accountId) return;
        if (folder === ALL_INBOXES) {
          // Every spanned account's inbox (the inbox form also keeps each folder list fresh).
          await Promise.all(spanAccounts().map(async ({ id }) => {
            try {
              await daemonCall('mobile.sync.refresh', { accountId: id });
            } catch (err) {
              set((s) => ({ syncState: { ...s.syncState, [id]: { state: 'error', code: errorCodeOf(err?.code), at: Date.now() } } }));
            }
          }));
          return;
        }
        try {
          await daemonCall('mobile.sync.refresh', folder && folder !== INBOX ? { accountId, folder } : { accountId });
        } catch (err) {
          set((s) => ({ syncState: { ...s.syncState, [accountId]: { state: 'error', code: errorCodeOf(err?.code), at: Date.now() } } }));
        }
      },
    };
  });
}

/** The page is on screen (no document, as in a unit test without jsdom: assume so). */
function isForeground() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/** The app's one store. */
export const useMobileStore = createMobileStore();
