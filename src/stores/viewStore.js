import { create } from 'zustand';
import { daemonCall } from '../services/daemonClient';
import { useMailStore } from './mailStore';
import { useSearchStore } from './searchStore.js';
import { useFieldStore } from './fieldStore';
import { useSettingsStore } from './settingsStore';
import { useViewHideStore } from './viewHideStore';
import { ownAddresses } from '../utils/ownAddresses';
import { getAccountCacheMailboxes } from '../services/cacheManager';
import { flattenMailboxes, resolveEmailLocation, rebaseFlags, rowIdentity, selectionKey, emailKey } from './slices/unifiedHelpers.js';
import { groupsByRecipient } from '../utils/recipientGroups.js';
import { normalizeSender } from '../utils/senderRules';
import { appendTerms, parseGroups, serializeGroups } from '../utils/queryGroups';
import { vaultWrites } from '../services/vaultWrites';
import { runAttachmentExport, startExportJob, viewExportKey } from '../services/attachmentExport';

// What a view is called (a starter by its builtin id): shared with the phone.
export { viewLabel, viewFolderLabel } from '../utils/viewLabel.js';

/// The part of a view's saved definition its layout comes from. A layout
/// change made against a different one is stale: an edit in Settings must not
/// stay hidden behind an old click in the toolbar.
export const viewPresentationStamp = def => JSON.stringify([def?.group || null, !!def?.showTimeline]);

/// How a saved view shows when nothing was changed for it. A view that saved
/// no grouping follows the app's own list mode. By recipient is a list to read
/// through under headings, not folders to open.
export function viewDefaults(view, settings) {
  const def = view?.def || {};
  return {
    listView: groupsByRecipient(def.group) ? 'list' : def.group ? 'explorer' : settings.emailListView,
    grouping: def.group || null,
    timeline: !!def.showTimeline,
  };
}

/// How a saved view is shown: list or explorer, what the explorer groups by,
/// and whether the timeline is on. Each is what the person last picked while
/// the view was open (`viewOverrides`), else `viewDefaults`. `overridden`
/// says the result differs from those defaults, not that a choice was ever
/// stored: picking the saved layout again leaves nothing for Reset to reset.
export function effectiveViewConfig(view, settings) {
  const defaults = viewDefaults(view, settings);
  const saved = settings.viewOverrides?.[view?.id];
  const override = saved?.stamp === viewPresentationStamp(view?.def || {}) ? saved : {};
  const config = {
    listView: override.listView ?? defaults.listView,
    grouping: override.grouping ?? defaults.grouping,
    timeline: override.timeline ?? defaults.timeline,
  };
  return { ...config, overridden: Object.keys(config).some(key => config[key] !== defaults[key]) };
}

/// The list mode on screen right now, for code outside the list itself.
export function currentListView() {
  const settings = useSettingsStore.getState();
  const { views, activeViewId } = useViewStore.getState();
  const view = activeViewId && views.find(saved => saved.id === activeViewId);
  return view ? effectiveViewConfig(view, settings).listView : settings.emailListView;
}

// How many views a free account may keep, and whether there is room for one more: shared with
// the phone (utils/viewLimit.js).
import { viewLimitReached } from '../utils/viewLimit.js';
import { viewDefFromSearch } from '../utils/viewDefFromSearch.js';
export { MAX_FREE_VIEWS, viewLimitReached, userViewCount } from '../utils/viewLimit.js';

/// Does the view search for no words at all? Adding words to such a view
/// narrows it from "everything its filters find" to those words, so the
/// builder warns first. Read through the parser: a saved `|| &&` is no words.
export function viewQueryIsEmpty(view) {
  return !serializeGroups(parseGroups(view?.def?.query || ''));
}

/// A view that names its accounts or folders finds nothing outside them, so one
/// that is given an email's words or sender also takes the email's own. One
/// that names none already reads them all.
const reachOf = (def, { accountId, mailbox } = {}) => {
  const widen = (list, item) => (list?.length && item && !list.includes(item) ? [...list, item] : null);
  const accounts = widen(def?.accounts, accountId);
  const mailboxes = widen(def?.mailboxes, mailbox);
  return { ...(accounts && { accounts }), ...(mailboxes && { mailboxes }) };
};
const normalizedSenders = list => [...new Set((list || []).map(normalizeSender).filter(Boolean))];

/// What the index calls a message (`MSG_KEY_SQL`): its Message-ID without the
/// brackets, else its folder and uid. Null for a row that names no folder, so
/// a view is never told to drop a key that no message holds.
export function viewMessageKey(email) {
  const id = String(email?.messageId ?? '').replace(/^[<>\s]+|[<>\s]+$/g, '');
  if (id) return id;
  const folder = email?.vaultDir || null;
  return folder && email?.uid != null ? `u:${folder}:${email.uid}` : null;
}

/// The folders of one account, and which of them are its bin, junk and
/// archive. A folder's name is a per-mailbox word, so "not the bin" is only
/// answerable here, never in the daemon.
export function accountPayload(account, mail) {
  const tree = getAccountCacheMailboxes(account.id)
    || (account.id === mail.activeAccountId ? mail.mailboxes : [])
    || [];
  const boxes = flattenMailboxes(tree);
  const specialUse = {};
  for (const box of boxes) {
    const use = box.specialUse || box.special_use;
    if (use && !specialUse[use]) specialUse[use] = box.path;
  }
  // The default From and every alias: "to me", "not from me" and Notes to
  // Self count them as the account's own, like the login.
  const login = (account.email || '').trim().toLowerCase();
  const settings = useSettingsStore.getState?.() || {};
  const aliases = ownAddresses({ account, sendAsAddress: settings.sendAsAddresses?.[account.id], aliases: settings.aliases?.[account.id] })
    .filter(address => address.toLowerCase() !== login);
  return {
    accountId: account.id,
    address: account.email || '',
    ...(aliases.length ? { aliases } : {}),
    // Local folders by display name too, so the daemon names their hits the
    // way their lists do (see searchTargets).
    knownMailboxes: [...boxes.map(box => box.path).filter(Boolean), ...(mail.localFolders?.[account.id] || []).map(f => f.name)],
    specialUse,
  };
}

/// The messages deleted here whose vault copy the index still holds, as
/// `{ account: { mailbox: [uid] } }`: the lists hide them by their tombstones
/// (`emailKey`), and no view counts what the lists do not show.
function goneByAccount(tombstones) {
  const gone = {};
  for (const key of tombstones || []) {
    const [, account, mailbox, uid] = /^([^|]*)\|(.*)\|(\d+)$/.exec(key) || [];
    if (mailbox) ((gone[account] ??= {})[mailbox] ??= []).push(Number(uid));
  }
  return gone;
}

function accountsPayload() {
  const mail = useMailStore.getState();
  const gone = goneByAccount(mail.deleteTombstones);
  return (mail.accounts || []).map(account => ({
    ...accountPayload(account, mail), ...(gone[account.id] ? { gone: gone[account.id] } : {}),
  }));
}

/// Opening a view is an await, and a second click must not land under the
/// first one's rows. Same shape the search store uses for its own runs.
let runGeneration = 0;
// The run now asking its view for folders, to open at the Inbox.
let askingHome = 0;
/// The editor's preview runs its own generation: a keystroke in Settings must
/// not cancel the view somebody has open on the mail screen.
let previewGeneration = 0;
/// `{ unread: true }` while the sidebar shows unread: the daemon then counts
/// it beside each total, in the same statement.
const unreadParam = () => useSettingsStore.getState().viewCountMode === 'total' ? {} : { unread: true };

/// The list's Unread filter: on, the open view is run narrowed to unread mail.
const unreadOnly = () => !!useMailStore.getState().unreadOnly;
const onlyUnreadParam = () => (unreadOnly() ? { onlyUnread: true } : {});
/// Is part of a view's unread badge outside its Inbox? By the badge too, not
/// the folders alone: Gmail's All Mail counts the Inbox's unread mail again.
const unreadPastInbox = (folders, badge) =>
  badge > folders.find(folder => folder.key === 'inbox')?.unread
  && folders.some(folder => folder.key !== 'inbox' && folder.unread > 0);
/// A re-run under the Unread filter no longer finds a message read since: the
/// ones the list keeps on screen for this filter session (`unreadKeep`, the
/// open message) stay.
function withKeptRows(rows) {
  const mail = useMailStore.getState();
  if (!mail.unreadOnly) return rows;
  const found = new Set(rows.map(row => selectionKey(row, mail)));
  const kept = useSearchStore.getState().searchResults.filter(row => {
    const key = selectionKey(row, mail);
    return !found.has(key) && (key === mail.selectedEmailId || mail.unreadKeep?.has(key));
  });
  return kept.length ? [...rows, ...kept] : rows;
}
/// A view grouped by a field needs its values before the rows are on screen:
/// arriving one rendered row at a time, they would group every row as "no
/// value" and then reshuffle the list under the reader. Bounded by the
/// evaluate limit, and a load that fails only costs the grouping.
async function loadGroupValues(def, rows) {
  if (!def?.group?.startsWith('field:') || !rows.length) return;
  const mail = useMailStore.getState();
  try {
    await useFieldStore.getState().loadRowValues(rows.map(email => ({ email, location: resolveEmailLocation(email, mail) })));
  } catch (error) {
    console.warn('[views] could not load the field values to group by:', error?.message || error);
  }
}
/// Rows a `views.evaluate` answers when it is not told how many.
const PAGE = 500;
/// `messagesLeft` took a number off the open view's total since it was last run.
let totalGuessed = false;
/// The latest re-run of the open view (`refreshOpenView`); an older answer is dropped.
let refreshRun = 0;

/// The count on its way, and the one queued behind it (`refreshCounts`).
let countsInFlight = null;
let countsNext = null;
/// The membership ask on its way, and the one queued behind it
/// (`refreshHiddenMembers`).
let hiddenInFlight = null;
let hiddenNext = null;
/// Bumped whenever the view on screen changes: a folder list that lands for
/// the view before it is dropped.
let foldersGeneration = 0;

/// The daemon's members (`views.rs` Member) as rows a selection or a delete
/// snapshots: each with its whole identity, as the daemon stamped it.
const memberRows = members => (members || [])
  .filter(m => m?.accountId && m.mailbox && m.uid != null)
  .map(m => ({
    uid: m.uid, accountId: m.accountId, mailbox: m.mailbox, _accountId: m.accountId, _mailbox: m.mailbox,
    messageId: m.messageId ?? null,
    ...(m.source ? { source: m.source } : {}),
    ...(m.nativeIdentity ? { nativeIdentity: m.nativeIdentity } : {}),
    ...(m.identityPending === true ? { identityPending: true } : {}),
    ...(m.localIdentity ? { localIdentity: m.localIdentity } : {}),
    ...(m.jmapId ? { _jmapId: m.jmapId } : {}),
    ...(m.copyOf ? { copyOf: m.copyOf } : {}),
  }));

/// The proved copies these messages (`{ accountId, mailbox, uid, messageId,
/// nativeIdentity }`) have in the other folders of their accounts, as
/// `memberRows` with the message each is a copy of (`copyOf`): what a delete
/// everywhere takes with them, and how many possible copies nothing proved
/// (`unproved`): those stay. `unchecked` when the daemon could not say: any there
/// are stay too, and the delete tells of it.
export async function otherCopies(messages) {
  try {
    const reply = await daemonCall('views.copies', { accounts: accountsPayload(), messages });
    return { rows: memberRows(reply?.copies), unproved: reply?.unproved || 0 };
  } catch (error) {
    console.warn('[views] could not look up the other copies:', error?.message || error);
    return { rows: [], unproved: 0, unchecked: true };
  }
}

/// The saved views that hold one message, in sidebar order, as the daemon says:
/// `{ available, viewIds, messageId }`, or `{ available: false, reason }`.
export async function viewsHolding({ accountId, mailbox, uid }) {
  try {
    return await daemonCall('views.holding', { accounts: accountsPayload(), accountId, mailbox, uid });
  } catch (error) {
    return { available: false, reason: error?.message || 'error', viewIds: [] };
  }
}

export const useViewStore = create((set, get) => ({
  views: [],
  /// The row of the open view to scroll into sight once it is drawn
  /// (`emailKey`), or null.
  reveal: null,
  /// View id → how many messages it holds, straight from the daemon. Never
  /// counted from the rows on screen: those are one page of one view.
  counts: {},
  /// The unread part of each view's count, `{ viewId: n }`: asked for only
  /// while the sidebar shows unread (`viewCountMode`).
  unreadCounts: {},
  /// How many messages the open view's last run found, past the rows shown.
  foundTotal: 0,
  /// Where the rows on screen stop: what `views.evaluate` takes for the page
  /// after them, or null when every message is listed.
  moreCursor: null,
  loadingMore: false,
  /// The folder a view was opened at without being asked (its Inbox), else
  /// null: the Unread filter leaves it for the whole view, which is what the
  /// view's badge counts, and comes back to it when turned off.
  homeFolderKey: null,
  /// The Unread filter was just turned on or off and the view has not been run
  /// for it yet: the rows on screen say nothing about what it holds.
  refiltering: false,
  /// The hide picker's last known numbers (`loadPickerMembers`), or null.
  pickerMembers: null,
  activeViewId: null,
  /// The sidebar's + asked for a new view; the Views settings page consumes
  /// this once on open. A prop cannot cross that gap — Settings is a window of
  /// its own.
  pendingNew: false,
  /// Why the last evaluation could not answer ("building", "unavailable",
  /// "off"), or null. An empty list is a different statement.
  unavailableReason: null,
  /// The rows on screen are the daemon's last answer for this view, from
  /// before the index opened (a relaunch). Run again once it can answer
  /// (ViewsReindexNotice); never from a count, which may be as old.
  stale: false,
  loading: false,
  /// The folders the open view finds mail in (`views.folders`), for the
  /// sidebar under its row: `[{ key, role?, name, count, targets }]`. Always
  /// the whole view's, and never a folder it finds nothing in.
  viewFolders: [],
  /// The one of them the view is narrowed to, or null for all of it.
  activeFolderKey: null,

  /// Asks which folders the open view finds mail in. A folder that emptied
  /// drops out, and when it was the one on screen the whole view comes back.
  refreshFolders: async () => {
    const id = get().activeViewId;
    if (!id) return;
    const mine = foldersGeneration;
    let reply;
    try {
      reply = await daemonCall('views.folders', { viewId: id, accounts: accountsPayload(), ...unreadParam() });
    } catch {
      return;
    }
    if (mine !== foldersGeneration || get().activeViewId !== id || !reply?.available) return;
    const folders = (reply.folders || []).filter(folder => folder?.key && folder.count > 0);
    set({ viewFolders: folders });
    if (get().rerunUnanswered()) return;
    const open = get().activeFolderKey;
    if (open && !folders.some(folder => folder.key === open)) await get().openView(id, { folder: null });
  },

  /// The index just answered (counts, folders), so a view on screen it could
  /// not answer before is run again: opened before the index after a
  /// relaunch, the badges came back and the list stayed on "cannot be shown".
  /// True when it asked. Not for `off`, which the index answering never ends.
  rerunUnanswered: () => {
    const { activeViewId, unavailableReason, loading } = get();
    if (!activeViewId || !unavailableReason || unavailableReason === 'off' || loading) return false;
    void get().openView(activeViewId);
    return true;
  },

  loadViews: async () => {
    const views = await daemonCall('views.list', {});
    set({ views: Array.isArray(views) ? views : [] });
    return get().views;
  },

  /// The hide picker's numbers: `{ view: { account: { mailbox: [uid] } } }`,
  /// each view's own mail as the lists show it, or null when the daemon
  /// cannot say (index building, call failed). Null shows no numbers and
  /// blocks no pick.
  loadPickerMembers: async () => {
    try {
      const reply = await daemonCall('views.picker_members', { accounts: accountsPayload() });
      const members = reply?.available && reply.members && typeof reply.members === 'object' ? reply.members : null;
      // Kept for the picker's next open, which shows it at once while this
      // asks again. An unknown answer keeps the last known one.
      if (members) set({ pickerMembers: members });
      return members;
    } catch {
      return null;
    }
  },

  /// `keepOnEmpty`:the daemon answers `{}` while the index cannot count, and a
  /// change made mid-build should not blank badges that were true a moment ago.
  /// One count at a time. Each runs every view over every account on the
  /// index lock a view being opened waits on, and opening a view, saving one,
  /// a tag change and the scheduler below all ask: run side by side they
  /// stacked into seconds of lock the next click queued behind. A call made
  /// while one runs gets the single count that starts after it.
  refreshCounts: ({ keepOnEmpty = false } = {}) => {
    if (countsInFlight) {
      countsNext ??= countsInFlight.then(() => {
        countsNext = null;
        return get().refreshCounts({ keepOnEmpty });
      });
      return countsNext;
    }
    // Beside the count, not behind it: the folders under the open view are
    // what a person looks at once it opens.
    void get().refreshFolders();
    countsInFlight = (async () => {
      try {
        const reply = await daemonCall('views.counts', { accounts: accountsPayload(), ...unreadParam() });
        const next = reply && typeof reply === 'object' ? reply : {};
        if (keepOnEmpty && !Object.keys(next).length) return;
        // Asked for unread, each view answers `{ total, unread }`; else its total.
        const counts = {};
        const unreadCounts = {};
        for (const [id, value] of Object.entries(next)) {
          if (value && typeof value === 'object') {
            counts[id] = value.total;
            unreadCounts[id] = value.unread;
          } else counts[id] = value;
        }
        const { counts: before, unreadCounts: beforeUnread } = get();
        set({ counts, unreadCounts });
        // `{}` is the index not answering; anything else is it answering.
        if (Object.keys(next).length && !get().rerunUnanswered()) {
          // The open view holds more or less mail than when it ran (new mail
          // arrived, one was moved in from elsewhere), or mail of it was read
          // somewhere else (another device): show it in place. Only
          // on a change, so the count its own run asks for does not run it again.
          const open = get().activeViewId;
          const moved = (then, now) => open in then && open in now && then[open] !== now[open];
          if (open && (totalGuessed || moved(before, counts) || moved(beforeUnread, unreadCounts))) void get().refreshOpenView();
        }
        // Whatever changed what a view counts changed what it holds. Not on
        // the early return above: an index mid-build would answer "unknown"
        // and briefly show every hidden message again.
        void refreshHiddenMembers();
        // The hide picker's numbers, once, so its first open has them.
        if (!get().pickerMembers) void get().loadPickerMembers();
      } catch {
        // A count that would not come is not worth an error in the sidebar.
      } finally {
        countsInFlight = null;
      }
    })();
    return countsInFlight;
  },

  /// Narrows the open view to one of its folders (`viewFolders`).
  openViewFolder: (key) => {
    const { activeViewId, viewFolders } = get();
    if (!activeViewId || !viewFolders.some(folder => folder.key === key)) return Promise.resolve(false);
    return get().openView(activeViewId, { folder: key });
  },

  /// `folder`: a key of `viewFolders`, to show only that folder of the view,
  /// or null for all of it. Left out, a re-run of the view on screen (an
  /// edit saved, the index done building) keeps the folder it was narrowed to.
  /// `inbox`: a view newly opened from the sidebar opens at its Inbox when it
  /// finds Inbox mail and its badge counts no unread mail elsewhere, its
  /// folders asked first; else (or with its folders not answering) the whole
  /// view, so the unread mail the badge promises is in the list.
  openView: async (view, { folder, inbox = false } = {}) => {
    const id = typeof view === 'string' ? view : view?.id;
    if (!id) return false;
    const mine = ++runGeneration;
    // The search box is not what is on screen any more; leaving the query and
    // its filters behind would let a later restart run a search nobody typed.
    useSearchStore.getState().clearSearch();
    const sameView = get().activeViewId === id;
    if (!sameView) {
      foldersGeneration += 1;
      // Another view is a move, like another account: the open message and the
      // ticked rows go with the list they came from. Left open, the message
      // covered the view on a phone. A re-run of the same view keeps them.
      const mail = useMailStore.getState();
      mail.closeEmail();
      mail.clearSelection();
    }
    let folderKey = folder === undefined ? (sameView ? get().activeFolderKey : null) : folder;
    if (!sameView || folder !== undefined) set({ homeFolderKey: null, reveal: null });
    if (inbox && !sameView) {
      // The Inbox is the selection until the folders say otherwise: the view's
      // row read as selected meanwhile, and a second click on it closed the view.
      set({ activeViewId: id, loading: true, unavailableReason: null, activeFolderKey: 'inbox', viewFolders: [] });
      askingHome = mine;
      try {
        const reply = await daemonCall('views.folders', { viewId: id, accounts: accountsPayload(), ...unreadParam() });
        if (mine !== runGeneration) return false;
        const folders = reply?.available ? (reply.folders || []).filter(entry => entry?.key && entry.count > 0) : [];
        set({ viewFolders: folders });
        if (folders.some(entry => entry.key === 'inbox') && !unreadPastInbox(folders, get().unreadCounts[id])) {
          set({ homeFolderKey: 'inbox' });
          if (!unreadOnly()) folderKey = 'inbox';
        }
      } catch {
        if (mine !== runGeneration) return false;
      }
      askingHome = 0;
    }
    const targets = folderKey ? get().viewFolders.find(folder => folder.key === folderKey)?.targets : null;
    set({
      activeViewId: id, loading: true, unavailableReason: null,
      activeFolderKey: targets ? folderKey : null,
      ...(sameView || inbox ? {} : { viewFolders: [] }),
    });
    let reply;
    // A flag still being written to the vault: opened without waiting, and
    // run again once it is in.
    const writing = vaultWrites();
    try {
      reply = await daemonCall('views.evaluate', { viewId: id, accounts: accountsPayload(), ...onlyUnreadParam(), ...(targets ? { folder: targets } : {}) });
    } catch (error) {
      if (mine !== runGeneration) return false;
      set({ loading: false, unavailableReason: 'error', stale: false });
      useSearchStore.getState().showRows([]);
      console.warn('[views] could not run the view:', error?.message || error);
      return false;
    }
    // A view opened while this one was still running owns the screen now.
    if (mine !== runGeneration) return false;
    if (!reply?.available) {
      // Not an empty view: the index could not answer at all, and the list
      // says why (`unavailableReason`). No rows either way: left alone, the
      // list kept showing the folder behind the view under the view's name,
      // and select-all acted on mail the view never found.
      set({ loading: false, unavailableReason: reply?.reason || 'unavailable', stale: false });
      useSearchStore.getState().showRows([]);
      return false;
    }
    const rows = reply.rows || [];
    await loadGroupValues((typeof view === 'object' && view?.def) || get().views.find(saved => saved.id === id)?.def, rows);
    if (mine !== runGeneration) return false;
    totalGuessed = false;
    set(state => ({
      loading: false,
      stale: !!reply.stale,
      // The badge counts the whole view, never one folder of it.
      foundTotal: reply.total ?? rows.length,
      moreCursor: reply.cursor ?? null,
      ...(typeof reply.total === 'number' && !targets && !unreadOnly() ? { counts: { ...state.counts, [id]: reply.total } } : {}),
    }));
    useSearchStore.getState().showRows(rows, reply.threadRows || []);
    if (writing) void writing.then(() => (mine === runGeneration ? get().refreshOpenView() : false));
    // The badge beside every view is only true as of its last count, and
    // opening one is the moment a person looks at them.
    void get().refreshCounts();
    return true;
  },

  /// Runs the open view again in place, for mail that came or went while it
  /// was on screen: no loading state, the folder it is narrowed to, the search
  /// box and the selection left as they are. A view opened (or closed) while
  /// this runs owns the screen and its answer is dropped. True when it showed rows.
  refreshOpenView: async ({ refilter = false } = {}) => {
    const { activeViewId: id, homeFolderKey, viewFolders, loading, unavailableReason } = get();
    if (!id || loading || unavailableReason) return false;
    // A search typed over the view owns the list until it is cleared.
    if (useSearchStore.getState().searchQuery?.trim()) return false;
    const mine = runGeneration;
    const run = ++refreshRun;
    if (refilter) set({ refiltering: true });
    // The folder the view opened at gives way to the whole view under the
    // Unread filter; one the user picked does not.
    const activeFolderKey = !homeFolderKey ? get().activeFolderKey : unreadOnly() ? null : (get().activeFolderKey ?? homeFolderKey);
    // As far down as the list was scrolled to, a page added meanwhile too.
    const listed = () => (refilter ? 0 : useSearchStore.getState().searchResults.length);
    const current = () => mine === runGeneration && run === refreshRun && get().activeViewId === id && !get().loading;
    try {
      const targets = activeFolderKey ? viewFolders.find(folder => folder.key === activeFolderKey)?.targets : null;
      const writing = vaultWrites();
      if (writing) await writing;
      if (!current()) return false;
      const { searchResults: shown, searchThreadRows: shownThreads } = useSearchStore.getState();
      const [found, threadRows] = [[], []];
      let reply;
      // The daemon answers a run in pages, however many rows it is asked for.
      do {
        const missing = listed() - found.length;
        try {
          reply = await daemonCall('views.evaluate', {
            viewId: id, accounts: accountsPayload(), ...onlyUnreadParam(), ...(targets ? { folder: targets } : {}),
            ...(missing > PAGE ? { limit: missing } : {}), ...(reply ? { cursor: reply.cursor } : {}),
          });
        } catch (error) {
          console.warn('[views] could not run the open view again:', error?.message || error);
          return false;
        }
        if (!current() || !reply?.available) return false;
        found.push(...(reply.rows || []));
        threadRows.push(...(reply.threadRows || []));
      } while (reply.cursor && reply.rows?.length && found.length < listed());
      const rows = withKeptRows(found);
      await loadGroupValues(get().views.find(saved => saved.id === id)?.def, rows);
      if (!current()) return false;
      if (useSearchStore.getState().searchQuery?.trim()) return false;
      totalGuessed = false;
      set({ foundTotal: reply.total ?? rows.length, moreCursor: reply.cursor ?? null, activeFolderKey });
      // A flag set while this ran is newer than the answer.
      const [now, mail] = [useSearchStore.getState(), useMailStore.getState()];
      now.showRows(rebaseFlags(shown, now.searchResults, rows, mail), rebaseFlags(shownThreads, now.searchThreadRows, threadRows, mail));
      return true;
    } finally {
      if (run === refreshRun && get().refiltering) set({ refiltering: false });
    }
  },

  /// The open view's next page, under the rows on screen. Dropped when the
  /// view was opened or run again meanwhile. True when it added to the list.
  loadMore: async () => {
    const { activeViewId: id, activeFolderKey, viewFolders, moreCursor, loadingMore, loading } = get();
    if (!id || !moreCursor || loadingMore || loading) return false;
    if (useSearchStore.getState().searchQuery?.trim()) return false;
    const [mine, run] = [runGeneration, refreshRun];
    const targets = activeFolderKey ? viewFolders.find(folder => folder.key === activeFolderKey)?.targets : null;
    set({ loadingMore: true });
    try {
      const reply = await daemonCall('views.evaluate', {
        viewId: id, accounts: accountsPayload(), ...onlyUnreadParam(), ...(targets ? { folder: targets } : {}), cursor: moreCursor,
      });
      const current = () => mine === runGeneration && run === refreshRun && get().moreCursor === moreCursor;
      if (!current() || !reply?.available) return false;
      await loadGroupValues(get().views.find(saved => saved.id === id)?.def, reply.rows || []);
      if (!current()) return false;
      const { searchResults: listed, searchThreadRows } = useSearchStore.getState();
      const known = new Set(listed.map(emailKey));
      const next = (reply.rows || []).filter(row => !known.has(emailKey(row)));
      set({ moreCursor: reply.cursor ?? null, foundTotal: reply.total ?? get().foundTotal });
      if (next.length) {
        useSearchStore.getState().showRows([...listed, ...next], [...(searchThreadRows || []), ...(reply.threadRows || [])]);
      }
      return true;
    } catch (error) {
      console.warn('[views] could not load more of the view:', error?.message || error);
      return false;
    } finally {
      set({ loadingMore: false });
    }
  },

  /// `count` messages of the open view were just deleted or moved: its total
  /// drops with its rows, not when the view is next run. A guess (a copy in
  /// another folder may stand in for a message): the next count proves it.
  messagesLeft: (count) => {
    if (!get().activeViewId || !(count > 0)) return;
    totalGuessed = true;
    set(state => ({ foundTotal: Math.max(0, state.foundTotal - count) }));
  },

  /// Select every message the open view finds: what its badge counts, not
  /// the rows the list renders (the pages loaded so far). The daemon names each one
  /// (`members`) with its Message-ID, so the selection's snapshots carry the
  /// evidence an action on a row never rendered needs. Resolves the number
  /// selected, or null when the view changed (or could not answer) first.
  selectAllInView: async () => {
    const id = get().activeViewId;
    if (!id) return null;
    const mine = runGeneration;
    let reply;
    try {
      const { activeFolderKey, viewFolders } = get();
      const targets = activeFolderKey ? viewFolders.find(folder => folder.key === activeFolderKey)?.targets : null;
      reply = await daemonCall('views.evaluate', {
        viewId: id, accounts: accountsPayload(), members: true, ...onlyUnreadParam(), ...(targets ? { folder: targets } : {}),
      });
    } catch (error) {
      console.warn('[views] could not list the view to select it:', error?.message || error);
      return null;
    }
    if (mine !== runGeneration || get().activeViewId !== id || !reply?.available) return null;
    const mail = useMailStore.getState();
    // A message deleted this session is still in the vault the index reads;
    // openView leaves it out of the rows, and the selection does too.
    // (searchStore.showRows, by the same `emailKey`)
    const tombstones = mail.deleteTombstones;
    const rows = memberRows(reply.members)
      .filter(row => !tombstones?.size || !tombstones.has(emailKey(row)));
    mail.setSelection(rows.map(row => selectionKey(row, mail)), rows);
    return rows.length;
  },

  closeView: () => {
    runGeneration += 1;
    foldersGeneration += 1;
    set({ activeViewId: null, reveal: null, unavailableReason: null, stale: false, loading: false, viewFolders: [], activeFolderKey: null, homeFolderKey: null, refiltering: false, moreCursor: null });
    useSearchStore.getState().clearSearch();
  },

  /// The Unread filter went on or off over the open view: run it again so its
  /// rows are the unread mail its badge counts, not what the page on screen
  /// happened to hold.
  followUnreadFilter: () => {
    const { activeViewId, loading } = get();
    if (!activeViewId) return;
    // Still asking for folders: that run reads the filter when it gets to the rows, and knows the
    // Inbox to come back to.
    if (loading && askingHome === runGeneration) return;
    // Opening: run it over, keeping the home folder that run may still set.
    if (loading) return void get().openView(activeViewId).then(() => { if (get().activeViewId === activeViewId) get().followUnreadFilter(); });
    void get().refreshOpenView({ refilter: true });
  },

  saveView: async (view) => {
    const saved = await daemonCall('views.save', { view });
    await get().loadViews();
    void get().refreshCounts();
    // Editing the view on screen changes what it holds; showing the old rows
    // under the new name would be the worst of both.
    if (get().activeViewId === view.id) void get().openView(view.id);
    return saved;
  },

  reorderViews: async (ids) => {
    await daemonCall('views.reorder', { ids });
    await get().loadViews();
  },

  deleteView: async (id) => {
    await daemonCall('views.delete', { id });
    if (get().activeViewId === id) get().closeView();
    await get().loadViews();
    void get().refreshCounts();
  },

  /// Make a view, or say why not. Both doors route here so the cap is decided
  /// once: hiding the + in Settings would still leave "save this search" open.
  createView: async (view, premium) => {
    // The cap is a fact about what is stored, not about what this window has
    // loaded. A Settings window opens with an empty list, and deciding on that
    // handed a full account one more view; the sidebar's + arrives before the
    // first `views.list` has even answered.
    const views = await get().loadViews().catch(() => get().views);
    if (viewLimitReached(views, premium)) return { ok: false, reason: 'limit' };
    const saved = await get().saveView(view);
    hideNewView(view.id);
    return { ok: true, view: saved };
  },

  /// The builder's words added to a saved view, each as a group of its own
  /// (`appendTerms`); every other filter is kept, and a view that already has
  /// every word is not saved again. Answers `{ ok: true,
  /// wasEmpty }`, `wasEmpty` saying the view searched for no words before, or
  /// `{ ok: false, reason: 'missing' }` for a view that is gone.
  addTermsToView: async (viewId, terms, where) => {
    let view = get().views.find(saved => saved.id === viewId);
    if (!view) view = (await get().loadViews()).find(saved => saved.id === viewId);
    if (!view) return { ok: false, reason: 'missing' };
    const wasEmpty = viewQueryIsEmpty(view);
    const before = view.def?.query || '';
    const query = appendTerms(before, terms);
    const reach = reachOf(view.def, where);
    // Every word already its own group: nothing to save, nothing to re-run.
    if (query === appendTerms(before, []) && !Object.keys(reach).length) return { ok: true, wasEmpty };
    await get().saveView({ ...view, def: { ...(view.def || {}), query, ...reach } });
    return { ok: true, wasEmpty };
  },

  /// A new view of the builder's words, named after the first, reading the
  /// email's account and, when given, its folder. Through `createView`, so the
  /// free cap is decided in the one place: answers what it answers.
  createViewFromTerms: async (terms, { accountId, mailbox = null, senders = [] } = {}, premium) => {
    const allowed = normalizedSenders(senders);
    const name = (terms || []).map(term => String(term ?? '').trim()).find(Boolean) || allowed[0] || '';
    const view = {
      id: globalThis.crypto?.randomUUID?.() || `view-${Date.now()}`,
      name,
      icon: 'tag',
      // The daemon puts a new view last on its own (see the Views page).
      position: 0,
      builtin: null,
      def: {
        query: appendTerms('', terms),
        accounts: accountId ? [accountId] : [],
        mailboxes: mailbox ? [mailbox] : [],
        ...(allowed.length ? { senders: allowed } : {}),
      },
    };
    return get().createView(view, premium);
  },

  /// Rewrite a view's sender rules and save it, or save nothing when the rules
  /// come out as they were. `change(def)` returns the new `{ senders,
  /// excludeSenders, excludeRecipients, excludeMessages, notFromMe }`. A rule is one or the other: allowing a
  /// sender lifts its block and blocking it lifts its allowance.
  /// `{ ok: false, reason: 'missing' }` for a view that is gone.
  changeViewRules: async (viewId, change) => {
    let view = get().views.find(saved => saved.id === viewId);
    if (!view) view = (await get().loadViews()).find(saved => saved.id === viewId);
    if (!view) return { ok: false, reason: 'missing' };
    const def = view.def || {};
    const next = change(def);
    const same = ['senders', 'excludeSenders', 'excludeRecipients', 'excludeMessages', 'notFromMe', 'accounts', 'mailboxes']
      .every(key => JSON.stringify(next[key] ?? def[key] ?? []) === JSON.stringify(def[key] ?? []));
    if (!same) await get().saveView({ ...view, def: { ...def, ...next } });
    return { ok: true };
  },

  /// Only mail from these senders (an address, or a domain with its subdomains).
  /// `where`: the account and folder of the email they were picked from.
  addSendersToView: (viewId, senders, where) => {
    const add = normalizedSenders(senders);
    return get().changeViewRules(viewId, def => ({
      senders: normalizedSenders([...(def.senders || []), ...add]),
      excludeSenders: normalizedSenders(def.excludeSenders).filter(sender => !add.includes(sender)),
      ...reachOf(def, where),
    }));
  },

  /// Never mail from these senders.
  blockSendersInView: (viewId, senders) => {
    const block = normalizedSenders(senders);
    return get().changeViewRules(viewId, def => ({
      senders: normalizedSenders(def.senders).filter(sender => !block.includes(sender)),
      excludeSenders: normalizedSenders([...(def.excludeSenders || []), ...block]),
    }));
  },

  /// Forget a sender's rule, allowed or blocked.
  removeSendersFromView: (viewId, senders) => {
    const drop = normalizedSenders(senders);
    return get().changeViewRules(viewId, def => ({
      senders: normalizedSenders(def.senders).filter(sender => !drop.includes(sender)),
      excludeSenders: normalizedSenders(def.excludeSenders).filter(sender => !drop.includes(sender)),
    }));
  },

  /// Never mail sent to this address, or let it back.
  setRecipientBlockedInView: (viewId, address, blocked) => {
    const [name] = normalizedSenders([address]);
    return get().changeViewRules(viewId, def => {
      const others = normalizedSenders(def.excludeRecipients).filter(item => item !== name);
      if (blocked && others.length !== (def.excludeRecipients || []).length) return {};
      return { excludeRecipients: blocked && name ? [...others, name] : others };
    });
  },

  /// None of the mail any of the person's accounts and aliases sent: the
  /// view's own Not from me setting, which the daemon resolves per account.
  hideOwnMailInView: viewId => get().changeViewRules(viewId, () => ({ notFromMe: true })),

  /// Forget every message kept out one by one.
  clearKeptOutMessages: viewId => get().changeViewRules(viewId, () => ({ excludeMessages: [] })),

  /// This one message does not belong, whoever sent it.
  /// `{ ok: false, reason: 'unkeyed' }` for a row that cannot be keyed.
  keepMessageOutOfView: async (viewId, email) => {
    const key = viewMessageKey(email);
    if (!key) return { ok: false, reason: 'unkeyed' };
    return get().changeViewRules(viewId, def => ({ excludeMessages: [...new Set([...(def.excludeMessages || []), key])] }));
  },

  /// Who sends what a view's words find, its sender rules left off:
  /// `{ available, senders: [{ address, name, count, own }] }`.
  loadViewSenders: (def, limit = 20) => daemonCall('views.senders', { def, accounts: accountsPayload(), limit }),

  /// The open email's distinctive terms:
  /// `{ available, keywords: [{ term, tf, df, kind, source }] }`, `kind` one
  /// of `identifier`, `phrase`, `word`, `source` `body` or `attachment`. With
  /// `withAttachments` the daemon reads the email's attachments too (slower,
  /// so asked for after the first answer). The email is placed the
  /// way every other row action places it (`rowIdentity`); one that cannot be
  /// placed (a unified row with no stamp) has no words to offer. A message the
  /// daemon cannot find rejects.
  loadKeywords: async (email, { withAttachments = false } = {}) => {
    const where = rowIdentity(email, useMailStore.getState());
    if (!where || where.uid == null) return { available: false, keywords: [] };
    return daemonCall('views.keywords', withAttachments ? { ...where, withAttachments: true } : where);
  },

  /// Who sends and what subjects carry one word, across the person's accounts:
  /// `{ available, total, senders, subjects }`.
  loadKeywordDetail: (term) => daemonCall('views.keyword_detail', { term, accounts: accountsPayload() }),

  /// Every real attachment a definition finds — or, for a search, the rows on
  /// screen — written flat into `destDir` by the daemon, as a job whose
  /// progress sits under `viewExportKey` while it runs. Answers
  /// `{ dir, files, skipped }`.
  /// `folder` is the one the person picked, `destDir` the new folder inside
  /// it: the shell holds the picked folder's access for the job
  /// (`startExportJob`).
  exportAttachments: (def, destDir, folder) => runAttachmentExport(viewExportKey(get().activeViewId), jobId => {
    // The view narrowed to one of its folders downloads that folder's.
    const { activeFolderKey, viewFolders } = get();
    const targets = activeFolderKey ? viewFolders.find(entry => entry.key === activeFolderKey)?.targets : null;
    return startExportJob('views.export_attachments', folder, {
      def, accounts: accountsPayload(), destDir, jobId, ...(targets ? { folder: targets } : {}),
    });
  }),
  exportRowAttachments: (rows, destDir, folder) => runAttachmentExport(viewExportKey(null), jobId =>
    startExportJob('views.export_attachments', folder, {
      messages: rows.filter(row => row._accountId && row._mailbox && row.uid != null)
        .map(row => ({ accountId: row._accountId, mailbox: row._mailbox, uid: row.uid })),
      destDir,
      jobId,
    })),

  /// What a definition would find, for the editor's preview. Never shows its
  /// rows on the mail screen — that is what `openView` is for — and answers
  /// with the same "could not answer" the sidebar already speaks.
  previewDef: async (def, limit = 25) => {
    const mine = ++previewGeneration;
    let reply;
    try {
      reply = await daemonCall('views.evaluate', { def, accounts: accountsPayload(), limit });
    } catch (error) {
      if (mine !== previewGeneration) return null;
      console.warn('[views] could not preview the view:', error?.message || error);
      return { available: false, reason: 'error', rows: [], total: 0 };
    }
    if (mine !== previewGeneration) return null;
    if (!reply?.available) return { available: false, reason: reply?.reason || 'unavailable', rows: [], total: 0 };
    return { available: true, reason: null, rows: reply.rows || [], total: reply.total || 0 };
  },

  /// The search on screen, as a view definition. `tags` are resolved from the
  /// names typed as `tag:` filters, so the saved view keeps working when a tag
  /// is renamed.
  defFromSearch: (tags = []) => {
    const { searchQuery, searchFilters } = useSearchStore.getState();
    return viewDefFromSearch(searchQuery, tags, searchFilters);
  },
}));

/// The badges after a change: a read, a star, a move or a delete made here,
/// or one a sync reports, can change what any view holds. Those come in
/// bursts (a select-all, the reads of a scroll, a sync naming ten folders),
/// so the count is asked for once, a beat after the last of them, off the
/// click path, and never twice at once: a change made while one count is on
/// its way asks for one more after it. The daemon counts from the search
/// index, which may take a moment more to catch up; the next change counts
/// again.
const COUNTS_DELAY_MS = 600;
let countsTimer = null;
let countsRunning = false;
let countsAgain = false;

export function scheduleViewCountsRefresh() {
  clearTimeout(countsTimer);
  countsTimer = setTimeout(runScheduledCounts, COUNTS_DELAY_MS);
}

async function runScheduledCounts() {
  countsTimer = null;
  if (countsRunning) {
    countsAgain = true;
    return;
  }
  // No view, no badge to keep true.
  if (!useViewStore.getState().views.length) return;
  countsRunning = true;
  try {
    await useViewStore.getState().refreshCounts({ keepOnEmpty: true });
  } finally {
    countsRunning = false;
    if (countsAgain) {
      countsAgain = false;
      scheduleViewCountsRefresh();
    }
  }
}

const hideViewMailOn = () => !!useSettingsStore.getState?.()?.hideViewMail;
/// The views picked to hide, or null for never picked (every view).
const hideViewMailViews = () => {
  const ids = useSettingsStore.getState?.()?.hideViewMailViews;
  return Array.isArray(ids) ? ids : null;
};
/// Each folder's own pick, account -> mailbox -> view ids.
const hideViewMailByMailbox = () => {
  const picks = useSettingsStore.getState?.()?.hideViewMailByMailbox;
  return picks && typeof picks === 'object' ? picks : {};
};
/// Each account's own pick, account -> view ids.
const hideViewMailByAccount = () => {
  const picks = useSettingsStore.getState?.()?.hideViewMailByAccount;
  return picks && typeof picks === 'object' ? picks : {};
};
/// Nothing to hide anywhere: the all-accounts pick is empty and no account
/// or folder picked a view of its own.
const nothingPicked = () => hideViewMailViews()?.length === 0
  && !Object.values(hideViewMailByAccount()).some(ids => ids?.length)
  && !Object.values(hideViewMailByMailbox()).some(boxes => Object.values(boxes || {}).some(ids => ids?.length));

/// Picks name views by id, so a view made later would be in none and its mail
/// would stay in the lists that hide the others'. It joins every pick that
/// hides something; an empty pick hides nothing on purpose, and none at all is
/// every view already.
const hideNewView = id => {
  const join = pick => (Array.isArray(pick) ? (pick.length ? [...new Set([...pick, id])] : pick)
    : pick && typeof pick === 'object' ? Object.fromEntries(Object.entries(pick).map(([key, value]) => [key, join(value)]))
      : pick);
  useSettingsStore.setState?.(({ hideViewMailViews, hideViewMailByAccount, hideViewMailByMailbox }) => ({
    hideViewMailViews: join(hideViewMailViews),
    hideViewMailByAccount: join(hideViewMailByAccount),
    hideViewMailByMailbox: join(hideViewMailByMailbox),
  }));
};

/// Which messages the saved views hold, for the lists that leave them out
/// (`useViewHideStore`). Only asked while `hideViewMail` is on; off, the
/// membership is forgotten so nothing stays hidden. The daemon runs every
/// view over every account on the index lock for this, so one ask at a time
/// and an ask made during one gets the single ask that starts after it, as
/// `refreshCounts` does. A failure keeps the last answer; an index that cannot
/// answer and has no last answer leaves it unknown, which shows everything.
export function refreshHiddenMembers() {
  if (!hideViewMailOn() || nothingPicked()) {
    // A queued ask finds the setting off and asks nothing.
    useViewHideStore.getState().clear();
    return Promise.resolve();
  }
  if (hiddenInFlight) {
    hiddenNext ??= hiddenInFlight.then(() => {
      hiddenNext = null;
      return refreshHiddenMembers();
    });
    return hiddenNext;
  }
  hiddenInFlight = (async () => {
    try {
      const viewIds = hideViewMailViews();
      const byAccount = hideViewMailByAccount();
      const byMailbox = hideViewMailByMailbox();
      const reply = await daemonCall('views.hidden_members', {
        accounts: accountsPayload(),
        ...(viewIds ? { viewIds } : {}),
        ...(Object.keys(byAccount).length ? { viewIdsByAccount: byAccount } : {}),
        ...(Object.keys(byMailbox).length ? { viewIdsByMailbox: byMailbox } : {}),
      });
      // Turned off (or every view unpicked) while the answer was on its way:
      // it must not hide anything.
      if (!hideViewMailOn() || nothingPicked()) useViewHideStore.getState().clear();
      else useViewHideStore.getState().setMembers(reply);
    } catch {
      // A daemon restarting is no news about the mail: what the views held a
      // moment ago stays hidden rather than flooding the folders.
      if (!hideViewMailOn() || nothingPicked()) useViewHideStore.getState().clear();
    } finally {
      hiddenInFlight = null;
    }
  })();
  return hiddenInFlight;
}

/// The setting flipped or the picked views (all folders or one) changed: on asks, off forgets. Also fires when the persisted
/// settings load at launch. `subscribe?.`: many specs mock the settings store
/// with `getState` alone, and importing this module must not throw there.
let stopHideViewMailWatch = null;
function watchHideViewMail() {
  stopHideViewMailWatch?.();
  stopHideViewMailWatch = useSettingsStore.subscribe?.((state, previous) => {
    if (state.hideViewMail === previous?.hideViewMail
      && state.hideViewMailViews === previous?.hideViewMailViews
      && state.hideViewMailByMailbox === previous?.hideViewMailByMailbox
      && state.hideViewMailByAccount === previous?.hideViewMailByAccount) return;
    void refreshHiddenMembers();
  }) || null;
}
watchHideViewMail();

/// Badges switched from totals to unread: totals alone were asked for, so
/// count again. Unread to totals needs nothing: the totals came with them.
useSettingsStore.subscribe?.((state, previous) => {
  if (previous?.viewCountMode === 'total' && state.viewCountMode !== 'total') scheduleViewCountsRefresh();
});

useMailStore.subscribe?.((state, previous) => {
  if (state.unreadOnly !== previous?.unreadOnly) useViewStore.getState().followUnreadFilter();
});

export function __resetViewCountsForTests() {
  clearTimeout(countsTimer);
  countsTimer = null;
  countsRunning = false;
  countsAgain = false;
  countsInFlight = null;
  countsNext = null;
  hiddenInFlight = null;
  hiddenNext = null;
  watchHideViewMail();
}
