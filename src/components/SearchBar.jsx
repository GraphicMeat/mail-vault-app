import { SearchShortcuts, SearchOperators, SearchFilterSheet as FilterSurface, useTagChoices, FolderSelect } from '../ui/mail/SearchTools.jsx';
import { SearchDateRange } from '../ui/mail/SearchDateRange.jsx';
import { SearchControls, useCompactReview } from './ui/primitives.js';
import { Button } from './ui/Button';
import { Popover } from './ui/Popover';
import React, { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import { useAccountStore } from '../stores/accountStore';
import { SaveSearchAsView } from './SaveSearchAsView';
import { useViewStore } from '../stores/viewStore';
import { useSearchStore } from '../stores/searchStore';
import { effectiveSearchMailboxConcurrency, hasPremiumAccess, useSettingsStore } from '../stores/settingsStore';
import { useMailStore } from '../stores/mailStore';
import { useTagStore } from '../stores/tagStore';
import { _resolveMailboxPath, flattenMailboxes } from '../stores/slices/unifiedHelpers';
import { SUBTREE_PREFIX, mailboxDescendants } from '../services/workflows/mailboxTree';
import { decodeImapUtf7, mailboxLabel } from '../utils/imapUtf7';
import { SEARCH_OPERATORS, parseSearchQuery } from '../utils/searchQuery';
import { splitSenders } from '../utils/queryGroups';
import { addTags, commitText, serializeTags, stillTyping, tokenizeQuery } from '../utils/searchTags';
import { SearchTagInput } from './SearchTagInput';
import { unifiedFolderName } from './sidebar/UnifiedFolderList';
import { SearchFilterFields } from './SearchFilterFields';
import { formatCount } from '../utils/formatCount';
import { useSearchSuggestions } from '../hooks/useSearchSuggestions';
import { searchFolders, searchTrees, suggestionMailboxes } from '../services/searchTargets';
import { accountsInScope } from '../services/accountGroups';
import { motion, AnimatePresence, useIsPresent } from 'framer-motion';
import {
  Search,
  X,
  Filter,
  SlidersHorizontal,
  AlertTriangle,
  ChevronDown,
  HardDrive,
  Cloud,
  Layers,
  Calendar,
  User,
  Paperclip,
  Folder,
  Trash2,
  TrendingUp,
  HelpCircle
} from 'lucide-react';
import { t, useT, getLocale } from '../i18n/index.js';
import { T } from '../i18n/T.jsx';
import { usePrivateAttr } from '../hooks/usePrivacy';

/// How long a search run while typing stands before Recent keeps it.
const KEEP_RECENT_MS = 2000;

const queryFrom = (tags, text) => serializeTags(addTags(tags, commitText(text)));

const LOCATION_OPTIONS = [
  { id: 'all', labelKey: 'search.location.all', icon: Layers },
  { id: 'server', labelKey: 'search.location.server', icon: Cloud },
  // Same rename as the sidebar's view filter: the place is called the vault
  // everywhere else in the product, so this control names it too.
  { id: 'local', labelKey: (import.meta.env.ARIA_PHONE ? 'mobile.settings.offline' : 'search.location.vault'), icon: HardDrive },
];

// "234 ms" under a second, "7.36 s" from one up. Never a grouped "7,355 ms":
// in a locale that groups with a dot that reads as seven milliseconds.
const formatDuration = ms => (ms < 1000
  ? t('search.durationMs', { ms: Math.round(ms) })
  : t('search.durationSeconds', {
    s: (ms / 1000).toLocaleString(getLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  }));

const isLocalRow = e => e.source === 'local' || e.source === 'local-only';
const isServerRow = e => e.source === 'server' || e.source === 'server-search';

// One group per lane, its count, what it read and how long it took together:
// "12/8,922 · 294 ms" for the vault, "6/7,179 · 8.52 s" for the server. A lane
// that did not run is left out; with no total its count stands alone; with no
// results it says only how long it looked.
function laneSummaries(rows, searched, laneMs) {
  const lane = (id, count, total, ms) => {
    const parts = [];
    if (count > 0) parts.push(total != null ? `${formatCount(count)}/${formatCount(total)}` : formatCount(count));
    if (ms != null) parts.push(formatDuration(ms));
    return parts.length ? { id, text: parts.join(' · ') } : null;
  };
  return [
    lane('local', rows.filter(isLocalRow).length, searched?.local, laneMs?.local),
    lane('server', rows.filter(isServerRow).length, searched?.server, laneMs?.server),
  ].filter(Boolean);
}

const LANE_META = {
  local: { labelKey: (import.meta.env.ARIA_PHONE ? 'mobile.settings.offline' : 'search.location.vault'), icon: HardDrive },
  server: { labelKey: 'search.location.server', icon: Cloud },
};

export function SearchBar({ autoFocus = false, shown: shownCount, listFilters, onCancel, onLiveSearch }) {
  const t = useT();
  const compact = useCompactReview();
  const pa = usePrivateAttr();
  const searchQuery = useSearchStore(s => s.searchQuery);
  const searchFilters = useSearchStore(s => s.searchFilters);
  const searchActive = useSearchStore(s => s.searchActive);
  const activeViewId = useViewStore(s => s.activeViewId);
  const isSearching = useSearchStore(s => s.isSearching);
  const searchProgress = useSearchStore(s => s.searchProgress);
  const searchIndexCoverage = useSearchStore(s => s.searchIndexCoverage);
  const searchFallback = useSearchStore(s => s.searchFallback);
  const searchError = useSearchStore(s => s.searchError);
  const searchCloseMatch = useSearchStore(s => s.searchCloseMatch);
  const searchResults = useSearchStore(s => s.searchResults);
  const shown = shownCount ?? searchResults.length;
  const searchDurationMs = useSearchStore(s => s.searchDurationMs);
  const searchLaneMs = useSearchStore(s => s.searchLaneMs);
  const searchSearched = useSearchStore(s => s.searchSearched);
  const setSearchQuery = useSearchStore(s => s.setSearchQuery);
  const setSearchFilters = useSearchStore(s => s.setSearchFilters);
  const performSearch = useSearchStore(s => s.performSearch);
  const restartSearch = useSearchStore(s => s.restartSearch);
  const clearSearch = useSearchStore(s => s.clearSearch);
  const mailboxes = useAccountStore(s => s.mailboxes);
  const accounts = useAccountStore(s => s.accounts);
  // The phone's search names the folders it could not read; an account's address when there are more.
  const failedTargets = useSearchStore(s => s.searchFailedFolders);
  const failedFolders = (failedTargets || []).map(({ accountId, folder }) => {
    const email = accounts?.length > 1 && accounts.find(account => account.id === accountId)?.email;
    return email ? `${mailboxLabel(folder)} (${email})` : mailboxLabel(folder);
  });
  // Offline it is every folder: one name and a count, so the results stay on the screen.
  const failedNames = failedFolders.length > 3
    ? `${failedFolders[0]} ${t('export.social.linksMore', { count: failedFolders.length - 1 })}`
    : failedFolders.join(', ');
  const accountMailboxes = useAccountStore(s => s.accountMailboxes);
  const activeMailbox = useAccountStore(s => s.activeMailbox);
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  const unifiedInbox = useAccountStore(s => s.unifiedInbox);
  const unifiedGroup = useAccountStore(s => s.unifiedGroup);
  const unifiedFolder = useAccountStore(s => s.unifiedFolder);
  const accountGroups = useSettingsStore(s => s.accountGroups);
  const hiddenAccounts = useSettingsStore(s => s.hiddenAccounts);
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const effectiveSearchConcurrency = useSettingsStore(state => effectiveSearchMailboxConcurrency(state));
  const isPremium = hasPremiumAccess(billingProfile);
  const operatorsHintSeen = useSettingsStore(s => s.searchOperatorsHintSeen);
  const markOperatorsHintSeen = useSettingsStore(s => s.markSearchOperatorsHintSeen);
  const recentFolded = useSettingsStore(s => s.recentSearchesCollapsed);
  const toggleRecentSearches = useSettingsStore(s => s.toggleRecentSearches);

  const {
    searchHistory,
    removeSearchFromHistory,
    clearSearchHistory,
    addFilterUsage,
    getPopularFilters,
    filterHistoryPeriodDays
  } = useSettingsStore();


  const [showFilters, setShowFilters] = useState(false);
  // The query as tags, plus the text being typed after them. The store keeps
  // one string, the tags joined (`serializeTags`).
  const [tags, setTags] = useState(() => tokenizeQuery(searchQuery));
  const [draft, setDraft] = useState('');
  const tagsRef = useRef(tags);
  tagsRef.current = tags;
  // The live query stays editable. External searches still restore their tags.
  // Only a query these tags do not already say is read back into tags, so a
  // tag of two words committed here is not split by its own search.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const pendingSearch = useRef(null);
  const cancelPending = () => clearTimeout(pendingSearch.current);
  // A search run while typing goes to Recent once it has stood a moment, or
  // at once when the search ends or Recent opens; a half-typed word never does.
  const unsaved = useRef('');
  const saving = useRef(null);
  const saveRecent = query => {
    clearTimeout(saving.current);
    unsaved.current = '';
    if (query.trim()) useSettingsStore.getState().addSearchToHistory?.(query.trim());
  };
  const keepRecent = () => saveRecent(unsaved.current);
  const runLive = query => {
    onLiveSearch?.();
    if (query != null) {
      setSearchQuery(query);
      unsaved.current = query;
      clearTimeout(saving.current);
      saving.current = setTimeout(keepRecent, KEEP_RECENT_MS);
    }
    performSearch({ recordHistory: false });
  };
  useEffect(() => () => { cancelPending(); keepRecent(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Leaving search drops the pause still running: its box stays mounted while it
  // folds away, and a clear from elsewhere may find no query to change.
  const present = useIsPresent();
  const searchGeneration = useSearchStore(s => s.searchGeneration);
  useEffect(() => {
    if (!present || !useSearchStore.getState().searchSnapshot) { cancelPending(); keepRecent(); }
  }, [present, searchGeneration]);
  // A Japanese, Korean or Chinese word is searched once the input method commits it.
  const composing = useRef(false);
  const editDraft = text => {
    setDraft(text);
    cancelPending();
    clearTimeout(saving.current);
    // A committed tag also empties the input, in the same render. Read the
    // resulting tags when the pause ends and never repeat an explicit run.
    if (!SearchControls || composing.current || stillTyping(text) || /(?:^|\s)\/\S*$/.test(text)) return;
    pendingSearch.current = setTimeout(() => {
      const next = queryFrom(tagsRef.current, text);
      if (next === useSearchStore.getState().searchQuery) return;
      runLive(next);
    }, 400);
  };
  // A filter applies as it is set. Typing a sender waits for a pause, like the words.
  const editFilters = patch => {
    const before = useSearchStore.getState().searchFilters;
    if (Object.keys(patch).every(key => before[key] === patch[key])) return;
    setSearchFilters(patch);
    cancelPending();
    pendingSearch.current = setTimeout(() => {
      runLive(stillTyping(draft) ? null : queryFrom(tagsRef.current, draft));
    }, patch.sender ? 400 : 0);
  };
  useEffect(() => {
    cancelPending();
    if (serializeTags(tagsRef.current) === searchQuery ||
        queryFrom(tagsRef.current, draft) === searchQuery ||
        (!tagsRef.current.length && draft === searchQuery)) return;
    setTags(tokenizeQuery(searchQuery));
    setDraft('');
  }, [searchQuery]);
  // Suggestions come from the accounts the search reads: the unified scope,
  // else the one on screen.
  const suggestAccountKey = useAccountStore(s => (s.unifiedInbox
    ? accountsInScope(s.accounts, { accountGroups, hiddenAccounts, group: s.unifiedGroup }).map(account => account.id).join('\n')
    : (s.activeAccountId || '')));
  const suggestAccounts = useMemo(() => (suggestAccountKey ? suggestAccountKey.split('\n') : []), [suggestAccountKey]);
  // ...and from the folders it reads: a sender seen only on Sent mail is no
  // pick for an inbox search.
  const suggestScopeKey = useAccountStore(s => suggestionMailboxes(s, searchFilters.folder).join('\n'));
  const suggestMailboxes = useMemo(() => (suggestScopeKey ? suggestScopeKey.split('\n') : []), [suggestScopeKey]);
  const indexSuggestions = useSearchSuggestions(suggestAccounts.length ? draft : '', suggestAccounts, suggestMailboxes);
  const labels = useTagStore(s => s.tags);
  const createTag = useTagStore(s => s.createTag);
  const suggestions = useTagChoices(draft, tags, indexSuggestions, labels);
  const [helpAnchor, setHelpAnchor] = useState(null);
  const [hintVisible, setHintVisible] = useState(false);
  const inputRef = useRef(null);
  const helpButtonRef = useRef(null);
  const filterRef = useRef(null);
  const searchContextRef = useRef(null);
  // Within the tap that opened the panel: iOS shows its keyboard for no later focus.
  useLayoutEffect(() => { if (autoFocus) inputRef.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Get popular filters
  const popularFilters = getPopularFilters();

  useEffect(() => {
    const current = { activeAccountId, activeMailbox, unifiedInbox, unifiedGroup, unifiedFolder, suggestAccountKey, concurrency: effectiveSearchConcurrency, isPremium };
    const previous = searchContextRef.current;
    searchContextRef.current = current;
    if (!previous) return;

    const accountOrModeChanged = previous.activeAccountId !== activeAccountId
      || previous.unifiedInbox !== unifiedInbox || previous.unifiedGroup !== unifiedGroup
      || previous.suggestAccountKey !== suggestAccountKey;
    const currentFolderChanged = searchFilters.folder === 'current'
      && (previous.activeMailbox !== activeMailbox || previous.unifiedFolder !== unifiedFolder);
    const entitlementChanged = previous.isPremium !== isPremium
      || previous.concurrency !== effectiveSearchConcurrency;
    // `searchActive` is also true while a saved view is on screen, and a view
    // is not a search this can restart: doing so runs an empty query and wipes
    // the rows out from under a sidebar entry that still says it is open.
    if (searchActive && !activeViewId && (accountOrModeChanged || currentFolderChanged || entitlementChanged)) restartSearch();
  }, [activeAccountId, activeMailbox, unifiedInbox, unifiedGroup, unifiedFolder, suggestAccountKey, effectiveSearchConcurrency,
    isPremium, searchFilters.folder, searchActive, restartSearch]);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (document.querySelector('[data-filter-sheet]')) return;
      if (filterRef.current && !filterRef.current.contains(e.target)) {
        setShowFilters(false);
      }
    };
    document.addEventListener('pointerdown', handleClickOutside, true);
    return () => document.removeEventListener('pointerdown', handleClickOutside, true);
  }, []);

  // Runs the search the tags say, with any text not yet committed folded in
  // as tags first (the Search button, or Enter on an empty box).
  const handleSearch = (e) => {
    cancelPending();
    const { searchFilters } = useSearchStore.getState();
    if (document.documentElement.dataset.shell === 'mobile') inputRef.current?.blur();
    e?.preventDefault();
    const next = addTags(tags, commitText(draft));
    const query = serializeTags(next);
    setTags(next);
    setDraft('');
    setSearchQuery(query);

    // Track filter usage
    for (const name of splitSenders(searchFilters.sender)) addFilterUsage('sender', name);
    if (searchFilters.folder && searchFilters.folder !== 'all') {
      addFilterUsage('folder', searchFilters.folder);
    }
    if (searchFilters.dateFrom || searchFilters.dateTo) {
      const dateRange = `${searchFilters.dateFrom || 'any'} to ${searchFilters.dateTo || 'any'}`;
      addFilterUsage('dateRange', dateRange);
    }
    if (searchFilters.hasAttachments) {
      addFilterUsage('hasAttachments', 'true');
    }

    // Saved as typed, operators and all, when it is asked for: the store also
    // saves a run that finishes, but one cleared, replaced or failed before
    // its last frame never reached the list.
    saveRecent(query);

    setTimeout(() => performSearch(), 0);
  };

  // Picking a suggestion consumes the draft. Editing a chip keeps the
  // separate text in the field and the results in sync.
  const handleTagsChange = (next, remaining = '') => {
    cancelPending();
    setTags(next);
    const query = queryFrom(next, remaining);
    if (query === serializeTags(tags) && query === searchQuery) return;
    setSearchQuery(query);
    saveRecent(query);
    setTimeout(() => performSearch(), 0);
  };

  const compose = active => event => {
    // Android composes every word, Latin ones too.
    if (event.target !== inputRef.current || /Android/.test(navigator.userAgent)) return;
    composing.current = active;
    if (active) cancelPending();
    else editDraft(event.target.value);
  };

  // The keyboard leaving can restore the split view before the click lands.
  const keepField = event => {
    if (document.documentElement.dataset.shell === 'mobile' && document.activeElement === inputRef.current &&
        event.target.closest('button') && event.currentTarget.contains(event.target)) event.preventDefault();
  };

  const openHelp = () => {
    const rect = helpButtonRef.current?.getBoundingClientRect();
    setHelpAnchor({ top: (rect?.bottom ?? 0) + 8, right: Math.max(8, window.innerWidth - (rect?.right ?? 0)) });
    setHintVisible(false);
    if (!operatorsHintSeen) markOperatorsHintSeen?.();
  };

  const closeHelp = () => {
    setHelpAnchor(null);
    helpButtonRef.current?.focus();
  };

  const locationPicker = (<select aria-label={t('sidebar.mailSource')}
                value={searchFilters.location}
                onChange={(e) => editFilters({ location: e.target.value })}
                className="appearance-none bg-mail-surface border border-mail-border rounded
                          px-2 py-0.5 text-xs text-mail-text cursor-pointer
                          focus:outline-none focus:border-mail-accent"
              >
                {LOCATION_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>{t(opt.labelKey)}</option>
                ))}
              </select>);

  const insertExample = (example) => {
    setHelpAnchor(null);
    handleTagsChange(addTags(tags, [...commitText(draft), ...commitText(example)]));
    setDraft('');
    inputRef.current?.focus();
  };

  const dismissHint = () => {
    setHintVisible(false);
    markOperatorsHintSeen?.();
  };

  // The sheet restores the complete query. Classic inline suggestions append to the current query.
  const handleHistorySelect = (query) => {
    cancelPending();
    if (SearchControls) {
      setTags([]);
      setDraft(query);
      setSearchQuery(query);
    } else {
      const next = addTags(tags, tokenizeQuery(query));
      setTags(next);
      setDraft('');
      setSearchQuery(serializeTags(next));
    }
    saveRecent(useSearchStore.getState().searchQuery);
    setTimeout(() => performSearch(), 0);
  };

  const handleClear = () => {
    cancelPending();
    keepRecent();
    setTags([]);
    setDraft('');
    clearSearch();
    setDetailsOpen(false);
    setShowFilters(false);
  };

  // The folder filter carries its own scope: `sub:X` means X and everything
  // filed under it. The select shows the folder either way; the checkbox is
  // what the prefix means.
  const scopedToBranch = String(searchFilters.folder).startsWith(SUBTREE_PREFIX);
  const pickedFolder = scopedToBranch
    ? String(searchFilters.folder).slice(SUBTREE_PREFIX.length)
    : searchFilters.folder;
  const lanes = laneSummaries(searchResults, searchSearched, searchLaneMs);
  const serverPending = isSearching && searchFilters.location !== 'local' && searchLaneMs?.server == null;
  // Nothing to include, nothing to offer. 'all' is already every folder, and a
  // folder with no folders under it — INBOX on any server, now that INBOX is
  // never a branch root — could only be ticked into a no-op.
  const mail = { accounts, activeAccountId, activeMailbox, mailboxes, accountMailboxes, unifiedInbox, unifiedGroup, unifiedFolder };
  const scopeSettings = { hiddenAccounts, accountGroups };
  const branchable = pickedFolder !== 'all' && searchTrees(mail, scopeSettings).some(tree => mailboxDescendants(
    _resolveMailboxPath(tree, pickedFolder === 'current' ? (unifiedInbox ? unifiedFolder || 'INBOX' : activeMailbox) : pickedFolder),
    flattenMailboxes(tree),
  ).length > 1);

  // The folder a `current` search reads, by the name the sidebar gives it: in
  // the unified view that is the unified folder, never the internal mailbox.
  const currentFolderName = unifiedInbox ? unifiedFolderName(unifiedFolder) : decodeImapUtf7(activeMailbox);

  const applyPopularFilter = (filter) => {
    switch (filter.type) {
      case 'sender':
        setSearchFilters({ sender: filter.value });
        break;
      case 'folder':
        setSearchFilters({ folder: filter.value });
        break;
      case 'dateRange':
        const [from, to] = filter.value.split(' to ');
        setSearchFilters({
          dateFrom: from === 'any' ? null : from,
          dateTo: to === 'any' ? null : to
        });
        break;
      case 'hasAttachments':
        setSearchFilters({ hasAttachments: true });
        break;
    }
    handleSearch();
  };

  const getFilterIcon = (type) => {
    switch (type) {
      case 'sender': return User;
      case 'folder': return Folder;
      case 'dateRange': return Calendar;
      case 'hasAttachments': return Paperclip;
      default: return Filter;
    }
  };

  const getFilterLabel = (filter) => {
    switch (filter.type) {
      case 'sender': return t('search.from', { filter: pa(filter.value, 'email') });
      case 'folder': return t('search.in', { filter: filter.value });
      case 'dateRange': return t('search.date', { filter: filter.value });
      case 'hasAttachments': return t('chat.topics.hasAttachments');
      default: return filter.value;
    }
  };

  const showFilterSheet = () => {
    setShowFilters(open => !open);
  };
  const current = currentFolderName === 'INBOX' ? t('sidebar.inbox') : currentFolderName;
  const applied = parseSearchQuery(searchQuery).folder || searchFilters.folder;
  const branch = applied.startsWith(SUBTREE_PREFIX);
  const folder = branch ? applied.slice(SUBTREE_PREFIX.length) : applied;
  const scope = folder === 'current' ? current : folder === 'all' ? t('search.allFolders') : unifiedFolderName(decodeImapUtf7(folder));
  const source = LOCATION_OPTIONS.find(option => option.id === searchFilters.location);
  const searching = isSearching && searchLaneMs?.local == null;
  const hasResults = searchActive && !activeViewId;
  const canSave = hasResults && shown > 0 && !isSearching &&
    (queryFrom(tags, draft) === searchQuery || (!tags.length && draft === searchQuery));
  const changed = searchFilters.sender || searchFilters.dateFrom || searchFilters.dateTo || searchFilters.hasAttachments
    || searchFilters.starred || searchFilters.folder !== 'all' || searchFilters.location !== 'all';

  // Above the recent searches in the box's list.
  const popularFiltersSection = (
    <div className="mb-3">
      <div className="flex items-center justify-between mb-2">
        <h4 className="text-xs font-medium text-mail-text-muted flex items-center gap-1">
          <TrendingUp size={12} />
          {t('search.popularFiltersLastDays', { days: filterHistoryPeriodDays })}
        </h4>
      </div>
      <div className="flex flex-wrap gap-2">
        {popularFilters.map((filter, idx) => {
          const Icon = getFilterIcon(filter.type);
          return (
            <button
              key={idx}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyPopularFilter(filter)}
              className="flex items-center gap-1.5 px-2 py-1 bg-mail-accent/10 border border-mail-accent/20
                        rounded-lg text-xs text-mail-accent-text hover:bg-mail-accent/20 transition-colors"
            >
              <Icon size={12} />
              <span className="max-w-[120px] truncate">{getFilterLabel(filter)}</span>
              <span className="text-[10px] opacity-70">({filter.count})</span>
            </button>
          );
        })}
      </div>
    </div>
  );

  const filterControl = (
    <div className="relative" ref={filterRef}>
      <button
        type="button"
        data-testid="search-filters-toggle"
        data-filtered={changed || undefined}
        aria-expanded={showFilters}
        aria-label={t('search.searchFilters')}
        aria-haspopup="dialog"
        onClick={showFilterSheet}
        className={`p-2 rounded-lg border transition-colors ${
          showFilters || changed
            ? 'bg-mail-accent/10 border-mail-accent text-mail-accent-text'
            : 'bg-mail-bg border-mail-border text-mail-text-muted hover:text-mail-text hover:border-mail-text-muted'
        }`}
      >
        {SearchControls ? <><SlidersHorizontal size={16} aria-hidden />{t('search.toolsFilters')}</> : <Filter size={16} />}
      </button>

      {/* Filter dropdown */}
      <AnimatePresence>
        {showFilters && (
          <FilterSurface onClose={() => setShowFilters(false)} onSearch={handleSearch}>

            {SearchControls && (
              <fieldset className="search-sources">
                <legend>{t('sidebar.mailSource')}</legend>
                <div>
                  {LOCATION_OPTIONS.map(({ id, labelKey, icon: Icon }) => (
                    <button key={id} type="button" aria-pressed={searchFilters.location === id}
                      onClick={() => editFilters({ location: id })}>
                      <Icon size={16} aria-hidden />{t(labelKey)}
                    </button>
                  ))}
                </div>
              </fieldset>
            )}
            <SearchFilterFields
              dateRange={SearchControls ? <SearchDateRange filters={searchFilters} onSetFilters={editFilters} /> : null}
              suggestAccounts={suggestAccounts} suggestMailboxes={suggestMailboxes}
              filters={searchFilters} onFilterChange={(key, value) => editFilters({ [key]: value })} onSetFilters={editFilters}
              folderField={(
                <div>
                  <label className="text-xs text-mail-text-muted mb-1 flex items-center gap-1">
                    <Folder size={12} />
                    {t('common.folder')}
                  </label>
                  <FolderSelect label={t('common.folder')} testId="search-folder-scope"
                    value={pickedFolder}
                    onChange={folder => editFilters({ folder: scopedToBranch && folder !== 'all' ? `${SUBTREE_PREFIX}${folder}` : folder })}
                    options={[
                      { value: 'current', label: t('search.currentFolderNamed', { folder: currentFolderName }) },
                      { value: 'all', label: t('search.allFolders') },
                      ...searchFolders(mail, scopeSettings).map(path => ({
                        value: path, label: unifiedInbox ? unifiedFolderName(decodeImapUtf7(path)) : decodeImapUtf7(path) })),
                    ]} />
                  {branchable && (
                    <label className="mt-1.5 flex items-center gap-1.5 text-xs text-mail-text-muted
                                      cursor-pointer">
                      <input
                        type="checkbox"
                        data-testid="search-include-subfolders"
                        checked={scopedToBranch}
                        onChange={(e) => editFilters({
                          folder: e.target.checked ? `${SUBTREE_PREFIX}${pickedFolder}` : pickedFolder })}
                        className="accent-mail-accent"
                      />
                      {t('search.includeSubfolders')}
                    </label>
                  )}
                </div>
              )} />
          </FilterSurface>
        )}
      </AnimatePresence>
    </div>
  );
  return (
    <div className={SearchControls ? 'mail-search' : 'relative'} onMouseDownCapture={keepField}
      onCompositionStart={compose(true)} onCompositionEnd={compose(false)}>
      {/* Keep the submit and filter controls aligned with the query. */}
      <form data-compact-search={compact || undefined} onSubmit={handleSearch} className="flex items-start gap-2">
        <SearchTagInput
          tags={tags}
          onTagsChange={handleTagsChange}
          onEditTags={SearchControls ? next => handleTagsChange(next, draft) : handleTagsChange}
          draft={draft}
          onDraftChange={editDraft}
          onSubmit={handleSearch}
          inputRef={inputRef}
          autoFocus={autoFocus}
          label={t('search.searchEmails')}
          placeholder={SearchControls ? t('mobile.search.placeholder') : t('search.searchEmails')}
          suggestions={suggestions}
          {...(!SearchControls && {
            recent: searchHistory,
            onPickRecent: handleHistorySelect,
            onRemoveRecent: removeSearchFromHistory,
            onClearRecent: clearSearchHistory,
            recentFolded,
            onToggleRecent: toggleRecentSearches,
            header: popularFilters.length > 0 ? popularFiltersSection : null,
            onFocus: () => { if (!operatorsHintSeen) setHintVisible(true); },
          })}
          leading={SearchControls ? (
            <button type="submit" aria-label={t('search.search')}>
              <Search size={19} aria-hidden />
            </button>
          ) : isSearching ? (
            <div className="animate-spin">
              <Search size={16} />
            </div>
          ) : (
            <Search size={16} />
          )}
          trailing={(
            // Location selector inside the box
            <div className="flex shrink-0 items-center gap-1 mt-0.5">
              {(tags.length > 0 || draft || searchActive) && (
                <Button variant="ghost" icon size="xs" className="hover:bg-mail-border"
                  type="button"
                  data-testid="search-clear"
                  aria-label={t('search.clearSearch')}
                  title={t('search.clearSearch')}
                  onClick={() => { handleClear(); inputRef.current?.focus(); }}
                >
                  <X size={14} className="text-mail-text-muted" />
                </Button>
              )}

              <Button ref={helpButtonRef} variant="ghost" icon size="xs" className="hover:bg-mail-border"
                type="button"
                data-testid="search-operators-help"
                aria-label={t('search.operators.title')}
                title={t('search.operators.title')}
                aria-haspopup="dialog"
                aria-expanded={!!helpAnchor}
                onClick={openHelp}
              >
                <HelpCircle size={14} className="text-mail-text-muted" />
              </Button>

              {!SearchControls && locationPicker}
            </div>
          )}
        />

        {SearchControls ? (
          <button type="button" className="search-cancel" data-testid="search-cancel" onClick={() => {
            handleClear();
            onCancel?.();
          }}>{t('common.cancel')}</button>
        ) : filterControl}

        {!SearchControls && <button
          type="submit"
          className="px-4 py-2 bg-mail-accent-fill hover:bg-mail-accent-hover text-white
                    font-medium rounded-lg text-sm transition-colors"
        >
          {compact ? <><Search size={18} /><span className="sr-only">{t('search.search')}</span></> : t('search.search')}
        </button>}
      </form>

      {SearchControls ? (
        <>
          <div className="search-tools">
            {filterControl}
            <SearchShortcuts {...{ draft, tags, setDraft, searchActive, searchFilters,
              searchHistory, handleHistorySelect, removeSearchFromHistory, clearSearchHistory,
              handleTagsChange, inputRef, labels }}
              onOpenHistory={keepRecent}
              onCreateTag={createTag}
              removeFilters={editFilters}
              popular={popularFilters.length > 0 && popularFiltersSection} />
            <SaveSearchAsView key={searchQuery} listFilters={listFilters} disabled={!canSave} />
          </div>
          <div className="search-scope">
            <button type="button" aria-haspopup="dialog" aria-expanded={showFilters}
              data-testid="search-scope" onClick={showFilterSheet}>
              <span>{branch ? t('search.inFolderAndSubfolders', { folder: scope }).trim() : scope}{unifiedInbox && ' · ' + (unifiedGroup ? pa(unifiedGroup, 'name') : t('mobile.search.allAccounts'))}
                {source && source.id !== 'all' && ' · ' + t(source.labelKey)}</span>
              <ChevronDown size={14} aria-hidden />
            </button>
            {hasResults && !searching && (
              <button type="button" aria-expanded={detailsOpen} data-testid="search-count"
                onClick={() => setDetailsOpen(open => !open)}>
                <span>{shown < searchResults.length
                  ? t('search.showingResults', { shown, count: searchResults.length })
                  : t('search.matchCount', { count: shown })}</span>
                <ChevronDown size={14} aria-hidden />
              </button>
            )}
          </div>
          {helpAnchor && <SearchOperators onClose={closeHelp} apply={insertExample}
                start={value => {
                  if (draft.trim()) handleTagsChange(addTags(tags, commitText(draft)));
                  setDraft(value);
                  closeHelp();
                  requestAnimationFrame(() => inputRef.current?.focus());
                }} />}
        </>
      ) : (
        <>
          <Popover
            open={!!helpAnchor}
            onClose={closeHelp}
            variant="panel"
            role="dialog"
            aria-label={t('search.operators.title')}
            data-testid="search-operators-panel"
            className="w-80 max-h-[70vh] overflow-y-auto"
            style={helpAnchor || undefined}
          >
            <h4 className="font-medium text-mail-text mb-1 flex items-center gap-2">
              <HelpCircle size={14} />
              {t('search.operators.title')}
            </h4>
            <p className="text-xs text-mail-text-muted mb-3">{t('search.operators.intro')}</p>
            <ul className="space-y-2.5">
              {SEARCH_OPERATORS.map((op, index) => (
                <li key={op.id} className="text-xs">
                  <div className="flex items-baseline justify-between gap-3">
                    {/* `has:attachment` is its own example; one of it is enough. */}
                    {op.syntax !== op.example && <code className="font-mono text-mail-text">{op.syntax}</code>}
                    <button
                      type="button"
                      autoFocus={index === 0}
                      title={t('search.operators.addToSearch')}
                      onClick={() => insertExample(op.example)}
                      className="font-mono text-mail-accent-text hover:underline truncate"
                    >
                      {op.example}
                    </button>
                  </div>
                  <div className="text-mail-text-muted mt-0.5">{t(`search.operators.${op.id}`)}</div>
                </li>
              ))}
            </ul>
          </Popover>

          {hintVisible && !operatorsHintSeen && (
            <div
              data-testid="search-operators-hint"
              role="note"
              className="mt-2 flex items-center gap-2 px-3 py-1.5 rounded-lg border border-mail-accent/20
                        bg-mail-accent/10 text-xs text-mail-text"
            >
              <HelpCircle size={12} className="shrink-0 text-mail-accent-text" aria-hidden="true" />
              <span className="flex-1">{t('search.operators.hint')}</span>
              <button type="button" onClick={openHelp} className="text-mail-accent-text underline underline-offset-2">
                {t('search.operators.hintShow')}
              </button>
              <Button variant="ghost" icon size="xs" aria-label={t('search.operators.hintDismiss')} onClick={dismissHint}>
                <X size={12} />
              </Button>
            </div>
          )}

        </>
      )}

      {/* Search results indicator */}
      {hasResults && (
        <div className="search-status text-xs text-mail-text-muted">
          {/* The vault answers long before the server: once its numbers are in,
              the summary shows and the server lane spins until it lands. */}
          {searching ? (
            <span className="flex items-center gap-2">
              <div className="animate-spin">
                <Search size={12} />
              </div>
              {searchProgress
                ? t('search.searchingServerFolder', { searchProgress: searchProgress.done, searchProgress2: searchProgress.total })
                : t('search.searchingLocalCacheArchivedEmails')}
            </span>
          ) : (
            <div className="desk-search-found">
              <div hidden={!!SearchControls && !detailsOpen} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0" data-testid="search-summary">
                  {shown < searchResults.length
                    ? t('search.showingResults', { shown, count: searchResults.length })
                    : SearchControls && searchResults.length === 1 ? t('search.foundOneResult') : <T k="search.foundResults" vars={{ count: searchResults.length }}
                     parts={[(s) => <span className="font-medium text-mail-text">{s}</span>]} />}
                  {branch ? t('search.inFolderAndSubfolders', { folder: scope })
                    : folder === 'all' ? t('search.inAllFolders')
                    : t(unifiedInbox ? 'search.inUnifiedFolder' : 'search.inFolder', { folder: scope })}
                  {/* The index counts every message in the folders searched; a
                      half-built one counts only what it has, so it says nothing.
                      The vault lane's own total says it already. */}
                  {searchSearched?.local == null && searchIndexCoverage?.complete && searchIndexCoverage.total > 0
                    && t('search.fromTotal', { total: formatCount(searchIndexCoverage.total) })}
                </span>
                {shown > 0 && !SearchControls && <span className="ml-auto max-w-full"><SaveSearchAsView listFilters={listFilters} /></span>}
              </div>
              {searchCloseMatch && searchResults.length > 0 && (
                <div className="mt-0.5 text-mail-text" role="status" data-testid="search-close-match">
                  {t('search.closeMatch', { query: pa(searchCloseMatch.label) })}
                </div>
              )}
              {(!SearchControls || detailsOpen || serverPending) && (lanes.length > 0 || serverPending || searchDurationMs != null) && (
                <div className="mt-0.5 flex flex-wrap items-center gap-x-4 gap-y-0.5 tabular-nums" data-testid="search-lanes">
                  {lanes.map(({ id, text }) => {
                    const { labelKey, icon: Icon } = LANE_META[id];
                    return (
                      <span key={id} className="inline-flex items-center gap-1" data-testid={`search-lane-${id}`}>
                        <Icon size={11} aria-hidden="true" />
                        <span className="text-mail-text">{t(labelKey)}</span> {text}
                      </span>
                    );
                  })}
                  {serverPending && (
                    <span className="inline-flex items-center gap-1" data-testid="search-lane-server-pending">
                      <Cloud size={11} aria-hidden="true" />
                      <span className="text-mail-text">{t('search.location.server')}</span>
                      <span className="inline-flex animate-spin">
                        <Search size={11} aria-hidden="true" />
                      </span>
                    </span>
                  )}
                  {/* No lane times on the frame: the whole search's. */}
                  {searchLaneMs?.local == null && searchLaneMs?.server == null && !serverPending && searchDurationMs != null && (
                    <span data-testid="search-duration">{formatDuration(searchDurationMs)}</span>
                  )}
                </div>
              )}
              {/* The index caps its rows; a silent cap reads as "that's all there is". */}
              {searchIndexCoverage?.matched > searchIndexCoverage?.shown && (
                <div className="text-xs text-mail-text-muted" data-testid="search-index-capped">
                  {t('search.indexShowingNewest', { shown: searchIndexCoverage.shown, matched: searchIndexCoverage.matched })}
                </div>
              )}
              {searchIndexCoverage && !searchIndexCoverage.complete && searchIndexCoverage.total > 0 && (
                <div className="text-xs text-mail-text-muted" data-testid="search-index-building">
                  {t('search.indexBuilding', { percent: Math.floor((100 * searchIndexCoverage.indexed) / searchIndexCoverage.total) })}
                </div>
              )}
            </div>
          )}
          {searchFallback && (
            <div className="mt-1 flex flex-wrap items-center gap-2" data-testid={`search-fallback-${searchFallback}`}>
              <span>{t(`search.fallback.${searchFallback}`)}</span>
              <button
                type="button"
                data-testid="search-fallback-index"
                onClick={() => useMailStore.getState().requestSettingsTab('storage')}
                className="underline underline-offset-2"
              >
                {t('search.fallback.openSettings')}
              </button>
              {effectiveSearchConcurrency === 1 && !isPremium && (
                <span className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="search-fallback-upgrade"
                    onClick={() => useMailStore.getState().requestSettingsTab('billing')}
                    className="underline underline-offset-2"
                  >
                    {t('search.fallback.upgrade')}
                  </button>
                </span>
              )}
            </div>
          )}
          {searchError && !isSearching && (
            <div className="mt-1" role="status" data-testid="search-error">
              {SearchControls && <AlertTriangle size={16} aria-hidden="true" />}
              {t(searchError, { folders: failedNames })}{' '}
              <button type="button" className="underline underline-offset-2" onClick={() => performSearch({ recordHistory: false })}>{t('common.retry')}</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
