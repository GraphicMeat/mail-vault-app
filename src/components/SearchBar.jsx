import { Button } from './ui/Button';
import { Popover } from './ui/Popover';
import React, { useState, useRef, useEffect, useMemo } from 'react';
import { useAccountStore } from '../stores/accountStore';
import { SaveSearchAsView } from './SaveSearchAsView';
import { useViewStore } from '../stores/viewStore';
import { useSearchStore } from '../stores/searchStore';
import { effectiveSearchMailboxConcurrency, hasPremiumAccess, useSettingsStore } from '../stores/settingsStore';
import { useMailStore } from '../stores/mailStore';
import { flattenMailboxes } from '../stores/slices/unifiedHelpers';
import { SUBTREE_PREFIX, mailboxDescendants } from '../services/workflows/mailboxTree';
import { decodeImapUtf7 } from '../utils/imapUtf7';
import { SEARCH_OPERATORS } from '../utils/searchQuery';
import { addTags, commitText, serializeTags, tokenizeQuery } from '../utils/searchTags';
import { SearchTagInput } from './SearchTagInput';
import { formatCount } from '../utils/formatCount';
import { useSearchSuggestions } from '../hooks/useSearchSuggestions';
import { suggestionMailboxes } from '../services/searchTargets';
import { accountsInScope } from '../services/accountGroups';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Search,
  X,
  Filter,
  ChevronDown,
  HardDrive,
  Cloud,
  Layers,
  Calendar,
  User,
  Paperclip,
  Star,
  Folder,
  Trash2,
  TrendingUp,
  HelpCircle
} from 'lucide-react';
import { t, useT, getLocale } from '../i18n/index.js';
import { T } from '../i18n/T.jsx';
import { usePrivateAttr, usePrivateInputClass } from '../hooks/usePrivacy';

const LOCATION_OPTIONS = [
  { id: 'all', labelKey: 'search.location.all', icon: Layers },
  { id: 'server', labelKey: 'search.location.server', icon: Cloud },
  // Same rename as the sidebar's view filter: the place is called the vault
  // everywhere else in the product, so this control names it too.
  { id: 'local', labelKey: 'search.location.vault', icon: HardDrive },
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
  local: { labelKey: 'search.location.vault', icon: HardDrive },
  server: { labelKey: 'search.location.server', icon: Cloud },
};

export function SearchBar({ autoFocus = false }) {
  const t = useT();
  const pa = usePrivateAttr();
  const privateInput = usePrivateInputClass();
  const searchQuery = useSearchStore(s => s.searchQuery);
  const searchFilters = useSearchStore(s => s.searchFilters);
  const searchActive = useSearchStore(s => s.searchActive);
  const activeViewId = useViewStore(s => s.activeViewId);
  const isSearching = useSearchStore(s => s.isSearching);
  const searchProgress = useSearchStore(s => s.searchProgress);
  const searchIndexCoverage = useSearchStore(s => s.searchIndexCoverage);
  const searchFallback = useSearchStore(s => s.searchFallback);
  const searchError = useSearchStore(s => s.searchError);
  const searchResults = useSearchStore(s => s.searchResults);
  const searchDurationMs = useSearchStore(s => s.searchDurationMs);
  const searchLaneMs = useSearchStore(s => s.searchLaneMs);
  const searchSearched = useSearchStore(s => s.searchSearched);
  const setSearchQuery = useSearchStore(s => s.setSearchQuery);
  const setSearchFilters = useSearchStore(s => s.setSearchFilters);
  const performSearch = useSearchStore(s => s.performSearch);
  const restartSearch = useSearchStore(s => s.restartSearch);
  const clearSearch = useSearchStore(s => s.clearSearch);
  const mailboxes = useAccountStore(s => s.mailboxes);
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
    addSearchToHistory,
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
  // The store's query only changes on submit, a recent pick, a clear, or
  // another view (Settings > Unsubscribe's sender link): show what it holds.
  // Only a query these tags do not already say is read back into tags, so a
  // tag of two words committed here is not split by its own search.
  useEffect(() => {
    if (serializeTags(tagsRef.current) === searchQuery) return;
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
  const suggestions = useSearchSuggestions(suggestAccounts.length ? draft : '', suggestAccounts, suggestMailboxes);
  // Where the operator help opens: under its button, right-aligned to it.
  const [helpAnchor, setHelpAnchor] = useState(null);
  const [hintVisible, setHintVisible] = useState(false);
  const inputRef = useRef(null);
  const helpButtonRef = useRef(null);
  const filterRef = useRef(null);
  const searchContextRef = useRef(null);

  // Get popular filters
  const popularFilters = useMemo(() => getPopularFilters(), [getPopularFilters]);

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
      if (filterRef.current && !filterRef.current.contains(e.target)) {
        setShowFilters(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Runs the search the tags say, with any text not yet committed folded in
  // as tags first (the Search button, or Enter on an empty box).
  const handleSearch = (e) => {
    e?.preventDefault();
    const next = addTags(tags, commitText(draft));
    const query = serializeTags(next);
    setTags(next);
    setDraft('');
    setSearchQuery(query);

    // Track filter usage
    if (searchFilters.sender) {
      addFilterUsage('sender', searchFilters.sender);
    }
    if (searchFilters.folder && searchFilters.folder !== 'current') {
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
    if (query.trim()) addSearchToHistory?.(query.trim());

    setTimeout(() => performSearch(), 0);
  };

  // A tag added, removed or edited runs the search it now says at once, with
  // no second Enter. Text still being typed stays out of it until committed.
  const handleTagsChange = (next) => {
    setTags(next);
    const query = serializeTags(next);
    if (query === serializeTags(tags)) return;
    setSearchQuery(query);
    setTimeout(() => performSearch(), 0);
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

  // A recent search's tags join the ones in the box (an empty box takes it
  // exactly as saved) and the search runs, as picking one always has.
  const handleHistorySelect = (query) => {
    const saved = tokenizeQuery(query);
    const next = tags.length ? addTags(tags, saved) : saved;
    setTags(next);
    setDraft('');
    setSearchQuery(serializeTags(next));
    setTimeout(() => performSearch(), 0);
  };

  const handleClear = () => {
    setTags([]);
    setDraft('');
    clearSearch();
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
  const branchable = pickedFolder !== 'all' && mailboxDescendants(
    pickedFolder === 'current' ? activeMailbox : pickedFolder,
    flattenMailboxes(mailboxes),
  ).length > 1;

  // The folder a `current` search reads, by the name the sidebar gives it: in
  // the unified view that is the unified folder, never the internal mailbox.
  const currentFolderName = unifiedInbox
    ? (unifiedFolder === 'INBOX' ? t('sidebar.inbox') : unifiedFolder)
    : decodeImapUtf7(activeMailbox);

  const handleFilterChange = (key, value) => {
    setSearchFilters({ [key]: value });
    // Auto-search when filters change if there's an active search
    if (searchActive || tags.length || draft.trim()) {
      setTimeout(() => performSearch(), 0);
    }
  };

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
    setTimeout(() => performSearch(), 0);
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

  const LocationIcon = LOCATION_OPTIONS.find(o => o.id === searchFilters.location)?.icon || Layers;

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

  return (
    <div className="relative">
      {/* Top-aligned: tags that wrap grow the box downwards, not the buttons. */}
      <form onSubmit={handleSearch} className="flex items-start gap-2">
        <SearchTagInput
          tags={tags}
          onTagsChange={handleTagsChange}
          draft={draft}
          onDraftChange={setDraft}
          onSubmit={handleSearch}
          inputRef={inputRef}
          autoFocus={autoFocus}
          label={t('search.searchEmails')}
          placeholder={t('search.searchEmails')}
          recent={searchHistory}
          onPickRecent={handleHistorySelect}
          onRemoveRecent={removeSearchFromHistory}
          onClearRecent={clearSearchHistory}
          recentFolded={recentFolded}
          onToggleRecent={toggleRecentSearches}
          suggestions={suggestions}
          header={popularFilters.length > 0 ? popularFiltersSection : null}
          onFocus={() => {
            if (!operatorsHintSeen) setHintVisible(true);
          }}
          leading={isSearching ? (
            <motion.div
              animate={{ rotate: 360 }}
              transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
            >
              <Search size={16} />
            </motion.div>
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
                  onClick={handleClear}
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

              <select
                value={searchFilters.location}
                onChange={(e) => handleFilterChange('location', e.target.value)}
                className="appearance-none bg-mail-surface border border-mail-border rounded
                          px-2 py-0.5 text-xs text-mail-text cursor-pointer
                          focus:outline-none focus:border-mail-accent"
              >
                {LOCATION_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>{t(opt.labelKey)}</option>
                ))}
              </select>
            </div>
          )}
        />

        {/* Filter button */}
        <div className="relative" ref={filterRef}>
          <button
            type="button"
            data-testid="search-filters-toggle"
            aria-expanded={showFilters}
            aria-label={t('search.searchFilters')}
            onClick={() => setShowFilters(!showFilters)}
            className={`p-2 rounded-lg border transition-colors ${
              showFilters || searchFilters.sender || searchFilters.dateFrom || searchFilters.dateTo || searchFilters.hasAttachments
                || searchFilters.starred
                ? 'bg-mail-accent/10 border-mail-accent text-mail-accent-text'
                : 'bg-mail-bg border-mail-border text-mail-text-muted hover:text-mail-text hover:border-mail-text-muted'
            }`}
          >
            <Filter size={16} />
          </button>

          {/* Filter dropdown */}
          <AnimatePresence>
            {showFilters && (
              <motion.div
                initial={{ opacity: 0, y: -10, scale: 0.95 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -10, scale: 0.95 }}
                className="absolute right-0 top-full mt-2 w-72 bg-mail-surface border border-mail-border
                          rounded-xl z-[100] p-4"
              >
                <h4 className="font-medium text-mail-text mb-3 flex items-center gap-2">
                  <Filter size={14} />
                  {t('search.searchFilters')}
                </h4>

                <div className="space-y-3">
                  {/* Folder */}
                  <div>
                    <label className="text-xs text-mail-text-muted mb-1 flex items-center gap-1">
                      <Folder size={12} />
                      {t('common.folder')}
                    </label>
                    <select
                      data-testid="search-folder-scope"
                      value={pickedFolder}
                      onChange={(e) => handleFilterChange('folder',
                        scopedToBranch && e.target.value !== 'all'
                          ? `${SUBTREE_PREFIX}${e.target.value}`
                          : e.target.value)}
                      className="w-full px-3 py-1.5 bg-mail-bg border border-mail-border rounded-lg
                                text-sm text-mail-text focus:border-mail-accent focus:outline-none"
                    >
                      <option value="current">{t('search.currentFolderNamed', { folder: decodeImapUtf7(activeMailbox) })}</option>
                      <option value="all">{t('search.allFolders')}</option>
                      {/* Flattened: a nested folder is a search target like any
                          other, and the top-level list left 50 of bson73's 59
                          unpickable. */}
                      {flattenMailboxes(mailboxes)
                        .filter(mb => !mb.noselect && mb.path !== activeMailbox)
                        .map(mb => (
                          <option key={mb.path} value={mb.path}>{decodeImapUtf7(mb.path)}</option>
                        ))
                      }
                    </select>
                    {branchable && (
                      <label className="mt-1.5 flex items-center gap-1.5 text-xs text-mail-text-muted
                                        cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid="search-include-subfolders"
                          checked={scopedToBranch}
                          onChange={(e) => handleFilterChange('folder',
                            e.target.checked ? `${SUBTREE_PREFIX}${pickedFolder}` : pickedFolder)}
                          className="accent-mail-accent"
                        />
                        {t('search.includeSubfolders')}
                      </label>
                    )}
                  </div>

                  {/* Sender */}
                  <div>
                    <label className="text-xs text-mail-text-muted mb-1 flex items-center gap-1">
                      <User size={12} />
                      {t('search.fromSender')}
                    </label>
                    <input
                      type="text"
                      value={searchFilters.sender}
                      onChange={(e) => handleFilterChange('sender', e.target.value)}
                      placeholder={t('search.emailName')}
                      className={`${privateInput} w-full px-3 py-1.5 bg-mail-bg border border-mail-border rounded-lg
                                text-sm text-mail-text placeholder-mail-text-muted
                                focus:border-mail-accent focus:outline-none`}
                    />
                  </div>

                  {/* Date range */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs text-mail-text-muted flex items-center gap-1">
                        <Calendar size={12} />
                        {t('search.dateRange')}
                      </label>
                      {(searchFilters.dateFrom || searchFilters.dateTo) && (
                        <button
                          type="button"
                          onClick={() => {
                            setSearchFilters({ dateFrom: null, dateTo: null });
                          }}
                          className="text-xs text-mail-text-muted hover:text-mail-accent-text transition-colors"
                        >
                          {t('common.reset')}
                        </button>
                      )}
                    </div>

                    {/* Quick presets */}
                    <div className="flex gap-1 mb-2">
                      {[
                        { label: t('search.week'), days: 7 },
                        { label: t('search.month'), days: 30 },
                        { label: t('search.threeMonths'), days: 90 },
                        { label: t('search.year'), days: 365 },
                      ].map(preset => {
                        const fromDate = new Date();
                        fromDate.setDate(fromDate.getDate() - preset.days);
                        const fromStr = fromDate.toISOString().split('T')[0];
                        const toStr = new Date().toISOString().split('T')[0];
                        const isActive = searchFilters.dateFrom === fromStr && searchFilters.dateTo === toStr;
                        return (
                          <button
                            key={preset.days}
                            type="button"
                            onClick={() => {
                              setSearchFilters({ dateFrom: fromStr, dateTo: toStr });
                            }}
                            className={`flex-1 px-1.5 py-1 text-[10px] rounded transition-colors ${
                              isActive
                                ? 'bg-mail-accent-fill text-white'
                                : 'bg-mail-bg border border-mail-border text-mail-text-muted hover:border-mail-accent hover:text-mail-text'
                            }`}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div className="relative">
                        <input
                          type="date"
                          value={searchFilters.dateFrom || ''}
                          max={searchFilters.dateTo || new Date().toISOString().split('T')[0]}
                          onChange={(e) => handleFilterChange('dateFrom', e.target.value || null)}
                          className="w-full px-2 py-1.5 bg-mail-bg border border-mail-border rounded-lg
                                    text-sm text-mail-text focus:border-mail-accent focus:outline-none"
                        />
                        {searchFilters.dateFrom && (
                          <button
                            type="button"
                            onClick={() => handleFilterChange('dateFrom', null)}
                            className="absolute right-7 top-1/2 -translate-y-1/2 p-0.5 hover:bg-mail-border rounded"
                          >
                            <X size={12} className="text-mail-text-muted" />
                          </button>
                        )}
                      </div>
                      <div className="relative">
                        <input
                          type="date"
                          value={searchFilters.dateTo || ''}
                          min={searchFilters.dateFrom || undefined}
                          max={new Date().toISOString().split('T')[0]}
                          onChange={(e) => handleFilterChange('dateTo', e.target.value || null)}
                          className="w-full px-2 py-1.5 bg-mail-bg border border-mail-border rounded-lg
                                    text-sm text-mail-text focus:border-mail-accent focus:outline-none"
                        />
                        {searchFilters.dateTo && (
                          <button
                            type="button"
                            onClick={() => handleFilterChange('dateTo', null)}
                            className="absolute right-7 top-1/2 -translate-y-1/2 p-0.5 hover:bg-mail-border rounded"
                          >
                            <X size={12} className="text-mail-text-muted" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="flex justify-between mt-1 text-[10px] text-mail-text-muted">
                      <span>{t('common.from')}</span>
                      <span>{t('common.to')}</span>
                    </div>
                  </div>

                  {/* Has attachments */}
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={searchFilters.hasAttachments}
                      onChange={(e) => handleFilterChange('hasAttachments', e.target.checked)}
                      className="custom-checkbox"
                    />
                    <Paperclip size={12} className="text-mail-text-muted" />
                    <span className="text-sm text-mail-text">{t('search.hasAttachments')}</span>
                  </label>

                  {/* Starred: the same as typing is:starred */}
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={!!searchFilters.starred}
                      onChange={(e) => handleFilterChange('starred', e.target.checked)}
                      className="custom-checkbox"
                    />
                    <Star size={12} className="text-mail-text-muted" />
                    <span className="text-sm text-mail-text">{t('search.starred')}</span>
                  </label>

                  {/* Clear filters */}
                  <button
                    type="button"
                    onClick={() => {
                      setSearchFilters({
                        location: 'all',
                        folder: 'current',
                        sender: '',
                        dateFrom: null,
                        dateTo: null,
                        hasAttachments: false,
                        starred: false,
                      });
                    }}
                    className="w-full mt-2 px-3 py-1.5 text-sm text-mail-text-muted
                              hover:text-mail-text hover:bg-mail-bg rounded-lg transition-colors"
                  >
                    {t('search.clearAllFilters')}
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Search button */}
        <button
          type="submit"
          className="px-4 py-2 bg-mail-accent-fill hover:bg-mail-accent-hover text-white
                    font-medium rounded-lg text-sm transition-colors"
        >
          {t('search.search')}
        </button>
      </form>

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

      {/* Search results indicator */}
      {searchActive && !activeViewId && (
        <div className="mt-2 text-xs text-mail-text-muted">
          {/* The vault answers long before the server: once its numbers are in,
              the summary shows and the server lane spins until it lands. */}
          {isSearching && searchLaneMs?.local == null ? (
            <span className="flex items-center gap-2">
              <motion.div
                animate={{ rotate: 360 }}
                transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
              >
                <Search size={12} />
              </motion.div>
              {searchProgress
                ? t('search.searchingServerFolder', { searchProgress: searchProgress.done, searchProgress2: searchProgress.total })
                : t('search.searchingLocalCacheArchivedEmails')}
            </span>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0" data-testid="search-summary">
                  <T k="search.foundResults" vars={{ count: searchResults.length }}
                     parts={[(s) => <span className="font-medium text-mail-text">{s}</span>]} />
                  {!scopedToBranch && searchFilters.folder === 'current' && (unifiedInbox
                    ? t('search.inUnifiedFolder', { folder: currentFolderName })
                    : t('search.inFolder', { folder: currentFolderName }))}
                  {!scopedToBranch && searchFilters.folder === 'all' && t('search.inAllFolders')}
                  {/* A branch count read as one folder's is the same lie the
                      INBOX-only "all folders" search used to tell. */}
                  {scopedToBranch && t('search.inFolderAndSubfolders', {
                    folder: pickedFolder === 'current' ? currentFolderName : decodeImapUtf7(pickedFolder),
                  })}
                  {/* The index counts every message in the folders searched; a
                      half-built one counts only what it has, so it says nothing.
                      The vault lane's own total says it already. */}
                  {searchSearched?.local == null && searchIndexCoverage?.complete && searchIndexCoverage.total > 0
                    && t('search.fromTotal', { total: formatCount(searchIndexCoverage.total) })}
                </span>
                {searchResults.length > 0 && <span className="ml-auto shrink-0"><SaveSearchAsView /></span>}
              </div>
              {(lanes.length > 0 || serverPending || searchDurationMs != null) && (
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
                      <motion.span className="inline-flex" animate={{ rotate: 360 }}
                        transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}>
                        <Search size={11} aria-hidden="true" />
                      </motion.span>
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
            </>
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
            <div className="mt-1" data-testid="search-error">{t(searchError)}</div>
          )}
        </div>
      )}
    </div>
  );
}
