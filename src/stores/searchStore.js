import { create } from 'zustand';
import { startMailSearch, cancelMailSearch } from '../services/mailSearch.js';
import { buildSearchTargets } from '../services/searchTargets.js';
import { useMailStore } from './mailStore';
import { effectiveSearchMailboxConcurrency, useSettingsStore } from './settingsStore';
import { emailKey } from './slices/unifiedHelpers';
import { parseSearchQuery } from '../utils/searchQuery';
import { viewDefFromRequest } from '../utils/viewDefFromSearch';
import { useTagStore } from './tagStore';
import { useFieldStore } from './fieldStore';
import { daemonCall } from '../services/daemonClient';
import * as searchRows from './searchRows';
import { registerRows } from './messageRows';

/// A `tag:` term that names no tag. It can match nothing, which is the point.
const MISSING_TAG = '\u0000none';

/// The rows a message must be identified by for the daemon to answer about it.
function askable(rows) {
    const items = [];
    const positions = [];
    rows.forEach((row, index) => {
      const accountId = row?._accountId || row?._srcAccountId;
      const mailbox = row?._mailbox;
      if (!accountId || !mailbox || row.uid == null) return;
      positions.push(index);
      items.push({ accountId, mailbox, uid: row.uid, ...(row.messageId ? { messageId: row.messageId } : {}) });
    });
    return { items, positions };
}

/// Which of these rows hold every named field condition. `value: null` asks
/// only that the field has been given some answer.
async function keepRowsWithFields(rows, conditions) {
  if (conditions.some(condition => !condition.fieldId)) return [];
  const { items, positions } = askable(rows);
  if (!items.length) return [];
  let lists = [];
  try {
    const reply = await daemonCall('fields.values', { items });
    lists = Array.isArray(reply?.values) ? reply.values : [];
  } catch {
    return [];
  }
  const keep = new Set();
  positions.forEach((rowIndex, askIndex) => {
    const values = lists[askIndex] || {};
    const matches = conditions.every(({ fieldId, value }) => {
      const held = values[fieldId];
      if (held === undefined) return false;
      if (value === null) return true;
      if (Array.isArray(held)) return held.some(entry => String(entry).toLocaleLowerCase() === value.toLocaleLowerCase());
      return String(held).toLocaleLowerCase() === value.toLocaleLowerCase();
    });
    if (matches) keep.add(rowIndex);
  });
  return rows.filter((_row, index) => keep.has(index));
}

/// Which of these rows carry every named tag. The daemon answers for the rows
/// it is handed, in order, so the key an assignment is stored under stays in
/// one place instead of being re-derived here.
async function keepRowsWithTags(rows, tagIds) {
  const { items, positions } = askable(rows);
  if (!items.length) return [];
  if (tagIds.includes(MISSING_TAG)) return [];
  let lists = [];
  try {
    const reply = await daemonCall('tags.for_messages', { items });
    lists = Array.isArray(reply?.tags) ? reply.tags : [];
  } catch {
    // The tag store could not answer; showing untagged rows would be a lie
    // about the filter, so the frame contributes nothing.
    return [];
  }
  const keep = new Set();
  positions.forEach((rowIndex, askIndex) => {
    const ids = lists[askIndex] || [];
    if (tagIds.every(tagId => ids.includes(tagId))) keep.add(rowIndex);
  });
  return rows.filter((_row, index) => keep.has(index));
}

const YIELD_WAIT_MS = 250;

function toEpochSeconds(value, inclusiveEnd = false) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  if (inclusiveEnd && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    date.setUTCHours(23, 59, 59, 0);
  }
  return Math.floor(date.getTime() / 1000);
}

/// Read through a function so the field lookup does not pin a store import
/// order at module load.
function mailStateForFields() {
  return useMailStore.getState();
}

function newSearchId(searchGeneration) {
  return globalThis.crypto?.randomUUID?.() || `mail-search-${Date.now()}-${searchGeneration}`;
}

/// The Search Filters as a new search has them (and Clear puts back).
export const DEFAULT_SEARCH_FILTERS = Object.freeze({
  location: 'all', // 'all' | 'server' | 'local'
  folder: 'all', // 'current' | 'all' | specific folder path
  sender: '',
  dateFrom: null,
  dateTo: null,
  hasAttachments: false,
  starred: false,
});

/// A search of its own: the app's (`useSearchStore`, the list's search) or a lesson's
/// (components/tips: the same parse, targets, daemon run and rows, never the list's state).
/// `history: false` keeps its runs out of the recent searches. The daemon runs one search at a
/// time, so a second store's run retires the first's: `yieldTo()` true says another search is
/// running that this one must not retire, and the run waits for it once its targets are built
/// (right before it would start in the daemon), checking again every `YIELD_WAIT_MS`.
export function createSearchStore({ history = true, yieldTo = null } = {}) {
  let generation = 0;
  let activeUnlisten = null;
  let activeId = null;

  function stopActiveRun() {
    const searchId = activeId;
    const unlisten = activeUnlisten;
    activeId = null;
    activeUnlisten = null;
    try { unlisten?.(); } catch { /* A stale listener is already harmless by ID. */ }
    if (searchId) void cancelMailSearch(searchId);
  }

  return create((set, get) => ({
    searchActive: false,
    // A search a lesson opened (its Show more) shows in the List while it lasts, whatever the
    // saved List / Explorer choice; Clear ends it, and the list goes back to that choice.
    searchInList: false,
    searchQuery: '',
    searchViewDefinition: null,
    searchFilters: { ...DEFAULT_SEARCH_FILTERS },
    searchResults: [],
    ...searchRows.emptyRows(),
    isSearching: false,
    activeSearchId: null,
    searchGeneration: 0,
    lastSequence: 0,
    searchSnapshot: null,
    // The run on screen came from a pause in typing: kept out of the recent searches, also when it is run again.
    searchLive: false,
    // The rows on screen are the last run's, kept until this one's first frame.
    searchStale: false,
    searchFallback: null,
    searchError: null, searchFailedFolders: null,
    // { query, sender, label } when nothing matched as typed and the rows are for the closest
    // words instead (core `close_match`), else null.
    searchCloseMatch: null,
    // { done, total } while either daemon lane is in flight, else null.
    searchProgress: null,
    // { indexed, total, complete, matched, shown } when the offline index answered the vault
    // half of the last search, null when the scan did.
    searchIndexCoverage: null,
    // When the running search started, and how long the last one took once its
    // terminal frame arrived (ms), for the summary under the box.
    searchStartedAt: null,
    searchDurationMs: null,
    // { local, server } messages each lane read, from the terminal frame; a
    // lane that did not run is null.
    searchSearched: null,
    // { local, server } ms each lane took, from the terminal frame; a lane that
    // did not run is null.
    searchLaneMs: null,

    /// Show rows the app did not search for — a saved view's result. They
    /// arrive in the same shape the index lane of a search produces, so they go
    /// through the same snapshot and the same `finalize`: custody glyphs, backup
    /// state and the copy-per-message rules are all in there, and a second
    /// render path would have to re-derive every one of them.
    /// `threadRows`: the rest of their conversations (`searchThreadRows`).
    showRows: (allRows, threadRows = null) => {
      const mail = useMailStore.getState();
      // The index reads the vault, and a message deleted this session keeps its
      // vault copy until a sync prunes it (or for good, when archived). The
      // tombstones the delete wrote are what the mail list already hides it by.
      const tombstones = mail.deleteTombstones;
      const present = rows => (tombstones?.size && rows ? rows.filter(row => !tombstones.has(emailKey(row))) : rows);
      const searchSnapshot = {
        backedUpKeys: mail.backedUpKeys,
        backedUpScopes: mail.backedUpScopes,
        backupConfigured: mail.backupConfigured,
        activeAccountId: mail.activeAccountId,
        activeMailbox: mail.activeMailbox,
      };
      stopActiveRun();
      set({
        searchGeneration: ++generation,
        activeSearchId: null,
        lastSequence: 0,
        searchSnapshot,
        searchStale: false,
        searchViewDefinition: null,
        searchActive: true,
        isSearching: false,
        searchProgress: null,
        searchError: null, searchFailedFolders: null,
        searchCloseMatch: null,
        searchFallback: null,
        searchIndexCoverage: null,
        searchStartedAt: null,
        searchDurationMs: null,
        searchSearched: null,
        searchLaneMs: null,
        ...searchRows.showRows(present(allRows), searchSnapshot, present(threadRows)),
      });
    },

    setSearchQuery: (query) => set({ searchQuery: query }),

    setSearchInList: (on) => set({ searchInList: !!on }),

    setSearchFilters: (filters) => set(state => ({
      searchFilters: { ...state.searchFilters, ...filters }
    })),

    handleSearchProgress: frame => {
      if (!frame) return;
      let accepted = false;
      let historyQuery = null;
      set(state => {
        if (frame.searchId !== state.activeSearchId
          || !Number.isFinite(frame.sequence)
          || frame.sequence <= state.lastSequence) return state;

        const frameRows = Array.isArray(frame.rows) ? frame.rows : [];
        const replaceAccountId = frame.replaceIndexAccountId;
        if (replaceAccountId != null && (typeof replaceAccountId !== 'string'
          || !replaceAccountId
          || frame.lane !== 'local'
          || frame.localMode !== 'index'
          || !Array.isArray(frame.rows)
          || frameRows.some(row => row?._accountId !== replaceAccountId))) return state;

        accepted = true;
        const terminal = !!frame.terminal;
        if (terminal && state.isSearching && !state.searchLive) {
          historyQuery = state.searchQuery.trim();
        }
        // A lane's count and time arrive when that lane finishes: the vault's on
        // its own frame ahead of the server, the server's on the terminal one.
        const hasLaneStats = frame.localMs != null || frame.serverMs != null
          || frame.localSearched != null || frame.serverSearched != null;
        const mergeLane = (prev, local, server) => ({
          local: local ?? prev?.local ?? null,
          server: server ?? prev?.server ?? null,
        });
        return {
          ...searchRows.addFrameRows(
            state.searchStale ? { ...state, indexedSearchRows: {}, searchRowsOutsideIndex: [] } : state,
            frameRows, replaceAccountId,
          ),
          searchStale: false,
          lastSequence: frame.sequence,
          // The vault lane's stats frame carries no folder counts; it must not
          // reset the server's "folder N of M" to 0 of 0.
          searchProgress: terminal ? null
            : hasLaneStats && !frameRows.length ? state.searchProgress
              : { done: frame.completed ?? 0, total: frame.total ?? 0 },
          searchIndexCoverage: frame.coverage ?? state.searchIndexCoverage,
          searchFallback: frame.fallbackReason ?? state.searchFallback,
          searchError: frame.errorKey || state.searchError,
          searchCloseMatch: frame.closeMatch ?? state.searchCloseMatch,
          isSearching: !terminal,
          searchDurationMs: terminal && state.searchStartedAt != null
            ? Math.max(0, Date.now() - state.searchStartedAt)
            : state.searchDurationMs,
          searchSearched: frame.localSearched != null || frame.serverSearched != null
            ? mergeLane(state.searchSearched, frame.localSearched, frame.serverSearched)
            : state.searchSearched,
          searchLaneMs: frame.localMs != null || frame.serverMs != null
            ? mergeLane(state.searchLaneMs, frame.localMs, frame.serverMs)
            : state.searchLaneMs,
        };
      });
      if (historyQuery && history) useSettingsStore.getState().addSearchToHistory?.(historyQuery);
      if (accepted && frame.terminal && activeId === frame.searchId) {
        activeId = null;
        const unlisten = activeUnlisten;
        activeUnlisten = null;
        try { unlisten?.(); } catch { /* The terminal event already ended this run. */ }
      }
    },

    removeSearchResults: keys => {
      if (!keys?.length) return;
      set(state => searchRows.dropCopies(state, keys) || state);
    },

    restartSearch: () => get().performSearch({ recordHistory: !get().searchLive }),

    performSearch: async ({ recordHistory = true } = {}) => {
      const runGeneration = ++generation;
      stopActiveRun();

      const { searchQuery, searchFilters } = get();
      const filters = { ...searchFilters };
      const query = String(searchQuery || '').trim();
      const mail = useMailStore.getState();
      const settings = useSettingsStore.getState();
      const searchSnapshot = {
        backedUpKeys: mail.backedUpKeys,
        backedUpScopes: mail.backedUpScopes,
        backupConfigured: mail.backupConfigured,
        activeAccountId: mail.activeAccountId,
        activeMailbox: mail.activeMailbox,
      };
      const {
        text: queryText, tags: tagNames, fields: fieldTerms, exclude, ...operators
      } = parseSearchQuery(query);
      // Typed operators win over the filter panel, for this search only: they
      // land on the copy, never on `searchFilters`.
      for (const [key, value] of Object.entries(operators)) {
        if (value) filters[key] = value;
      }
      // A name nobody has a tag for resolves to nothing, and a search for it
      // must return nothing rather than silently ignoring the filter.
      const tagIds = tagNames.map(name => {
        const tag = useTagStore.getState().tags
          .find(item => item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
        return tag ? tag.id : MISSING_TAG;
      });
      // A field name nobody has resolves to nothing, and a search for it must
      // return nothing rather than quietly dropping the condition.
      const schema = useFieldStore.getState().fieldsFor(mailStateForFields().activeAccountId) || [];
      const fieldConditions = fieldTerms.map(term => ({
        fieldId: schema.find(field => field.name.toLocaleLowerCase() === term.name.toLocaleLowerCase())?.id || null,
        value: term.value,
      }));
      const hasCriteria = !!(queryText || tagIds.length || fieldConditions.length || filters.sender || filters.dateFrom
        || filters.dateTo || filters.hasAttachments || filters.to || filters.unread || exclude.length
        || operators.folder || filters.subject || filters.starred);

      set({
        searchGeneration: runGeneration,
        activeSearchId: null,
        searchViewDefinition: null,
        searchThreadRows: null,
        lastSequence: 0,
        searchSnapshot,
        searchLive: !recordHistory,
        searchStale: hasCriteria && !recordHistory,
        ...(hasCriteria && !recordHistory
          ? { excludedSearchCopies: new Set() }
          : { searchResults: [], ...searchRows.emptyRows() }),
        isSearching: hasCriteria,
        searchActive: hasCriteria,
        // A search that ends this way ends its List too, unless its box is only being retyped.
        ...(hasCriteria || !recordHistory ? {} : { searchInList: false }),
        searchStartedAt: hasCriteria ? Date.now() : null,
        searchDurationMs: null,
        searchSearched: null,
        searchLaneMs: null,
        searchProgress: null,
        searchIndexCoverage: null,
        searchFallback: null,
        searchError: null, searchFailedFolders: null,
        searchCloseMatch: null,
      });
      if (!hasCriteria) return;

      let searchId = null;
      try {
        const targets = await buildSearchTargets(mail, settings, filters);
        if (runGeneration !== generation) return;
        // Another search started while the targets were built: this one waits for it rather
        // than retire it in the daemon.
        while (yieldTo?.()) {
          await new Promise(resolve => setTimeout(resolve, YIELD_WAIT_MS));
          if (runGeneration !== generation) return;
        }

        searchId = newSearchId(runGeneration);
        const request = {
          searchId,
          query: queryText,
          sender: filters.sender || null,
          to: filters.to || null,
          unread: filters.unread ? true : null,
          subject: filters.subject || null,
          // `is:starred` or the Filters panel's Starred.
          starred: filters.starred ? true : null,
          exclude,
          dateFrom: toEpochSeconds(filters.dateFrom),
          dateTo: toEpochSeconds(filters.dateTo, true),
          hasAttachments: !!filters.hasAttachments,
          location: filters.location || 'all',
          concurrency: effectiveSearchMailboxConcurrency(settings),
          targets,
          ...(recordHistory ? {} : { live: true }),
        };
        activeId = searchId;
        set({ activeSearchId: searchId, searchViewDefinition: viewDefFromRequest(request, tagIds, fieldConditions) });

        let ordered = Promise.resolve();
        const narrows = tagIds.length || fieldConditions.length;
        const onFrame = frame => {
          // Saved as a view, the search keeps the words that found something.
          if (frame.closeMatch && get().activeSearchId === searchId) {
            const { query: closeQuery, sender } = frame.closeMatch;
            set({ searchViewDefinition: viewDefFromRequest({ ...request, query: closeQuery, sender }, tagIds, fieldConditions) });
          }
          if (!narrows) return get().handleSearchProgress(frame);
          // Frames are sequenced and a later one is dropped once an earlier
          // sequence has landed, so the awaited filtering has to stay in order.
          ordered = ordered.then(async () => {
            let rows = Array.isArray(frame.rows) ? frame.rows : [];
            if (tagIds.length) rows = await keepRowsWithTags(rows, tagIds);
            if (fieldConditions.length && rows.length) rows = await keepRowsWithFields(rows, fieldConditions);
            else if (fieldConditions.length) rows = [];
            get().handleSearchProgress({ ...frame, rows });
          }).catch(() => {});
          return ordered;
        };
        const { unlisten } = await startMailSearch(request, onFrame, () => {
          const state = get();
          if (runGeneration !== generation || state.activeSearchId !== searchId || !state.isSearching) return;
          return state.performSearch({ recordHistory });
        });
        if (runGeneration !== generation || get().activeSearchId !== searchId) {
          try { unlisten?.(); } catch { /* This run is already obsolete. */ }
          // A Clear can cancel before registration; after the ack, cancel is certain to find it.
          void cancelMailSearch(searchId);
          return;
        }
        if (get().isSearching) {
          activeUnlisten = unlisten;
        } else {
          if (activeId === searchId) activeId = null;
          try { unlisten?.(); } catch { /* A terminal event arrived before the start reply. */ }
        }
      } catch (error) {
        if (runGeneration !== generation) return;
        if (activeId === searchId) activeId = null;
        activeUnlisten = null;
        set({
          activeSearchId: null,
          isSearching: false,
          searchProgress: null,
          searchError: error?.message || 'errors.searchFailed',
          ...(get().searchStale ? { searchStale: false, searchResults: [], ...searchRows.emptyRows() } : {}),
        });
      }
    },

    clearSearch: () => {
      const searchGeneration = ++generation;
      stopActiveRun();
      set({
        searchGeneration,
        activeSearchId: null,
        lastSequence: 0,
        searchSnapshot: null,
        searchLive: false,
        searchStale: false,
        searchActive: false,
        searchInList: false,
        searchQuery: '',
        searchViewDefinition: null,
        searchFilters: { ...DEFAULT_SEARCH_FILTERS },
        searchResults: [],
        ...searchRows.emptyRows(),
        isSearching: false,
        searchProgress: null,
        searchIndexCoverage: null,
        searchFallback: null,
        searchError: null, searchFailedFolders: null,
        searchCloseMatch: null,
        searchStartedAt: null,
        searchDurationMs: null,
        searchSearched: null,
        searchLaneMs: null,
      });
    },
  }));
}

export const useSearchStore = createSearchStore();

// A search's rows are in none of the lists the mail store holds, so they are a
// container of their own: a hit is patched here (the list and both pools, or
// the next frame rebuilds the row from the pools) and found here by every
// resolver of a selection key.
//
// A row that names no account (in either field) or folder is not a row anything can key: the
// uid alone names a different message in every other folder, and painting
// another message's row read is worse than leaving a stale bold one.
const stamped = row => !!((row?._accountId || row?._srcAccountId) && row._mailbox);
registerRows({
  name: 'searchRows',
  store: useSearchStore,
  fields: ['searchResults', 'indexedSearchRows', 'searchRowsOutsideIndex', 'searchThreadRows'],
  rank: 50,
  rows: state => searchRows.heldRows(state.searchResults, state.searchThreadRows).filter(stamped),
  held: state => searchRows.heldRows(state.searchResults, state.searchThreadRows).filter(stamped),
  mapRows: (state, ctx) => searchRows.mapRows(state, row => {
    const key = stamped(row) ? ctx.hit(row) : null;
    return key === null ? row : ctx.mapRow(row, key);
  }),
});
