// The live samples of lessons 15, 16, 18 and 19 (src/data/tips.js `sample`), drawn by the app's
// own parts over the person's own mail (20, 22, 24 and 25 have files of their own: KeepSample,
// GroupsSample, SafetySample and NetworkSample):
//
// - 'search' (15) and 'filters' (16): the search box (SearchTagInput) and, for 16, the Search
//   Filters' fields (SearchFilterFields), running the app's search (a search store of its own:
//   the same parse, targets, daemon run and rows, never the list's search or its history). The
//   first 10 hits show as the list's rows. Two things reach the app, as the owner asked: Show more
//   opens the list's search with the query (and the filters), and a click on a hit opens it.
// - 'explorer' (18): the mailbox with the list toolbar's Timeline and List / Explorer switch and
//   the real Explorer (Browse by, Date detail, the path), every change in the sample only.
// - 'views' (19): a view built in the sample (a sender, attachments, a word or starred): the inbox
//   with its mail hidden beside the view's own list, Hide view mail on and off. Make this view
//   creates it for real (the free plan's limit decided by the view store) and Hide it from my
//   inbox turns the real Hide view mail on for it.
//
// A preview (`readOnly`) searches, opens and makes nothing.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { EyeOff, Filter, Search, Sparkles } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useMailStore } from '../../stores/mailStore';
import { createSearchStore, useSearchStore, DEFAULT_SEARCH_FILTERS } from '../../stores/searchStore';
import { hasPremiumAccess, useSettingsStore } from '../../stores/settingsStore';
import { useViewStore, MAX_FREE_VIEWS } from '../../stores/viewStore';
import { useTagStore } from '../../stores/tagStore';
import { emailKey } from '../../stores/slices/unifiedHelpers';
import { usePrivateAttr, usePrivateInputClass } from '../../hooks/usePrivacy';
import { addTags, commitText, serializeTags } from '../../utils/searchTags';
import { viewDefFromSearch } from '../../utils/viewDefFromSearch';
import { compareNames } from '../../utils/collation';
import { firstRowOfMonth, monthBuckets } from '../../utils/dateBuckets';
import { ExplorerView } from '../ExplorerView';
import { SearchTagInput } from '../SearchTagInput';
import { SearchFilterFields } from '../SearchFilterFields';
import { MonthHeader } from '../email/DateScrubber';
import { ListViewSwitch, TimelineToggle } from '../email/ListModeControls';
import { Button } from '../ui/Button';
import { Private } from '../privacy/Private';
import { MiniWindow, rowLook } from './MiniWorkspace';
import { SampleRow, useOwnRowLook } from './sampleRows';
import { KeepSample } from './KeepSample';
import { GroupsSample } from './GroupsSample';
import { SafetySample } from './SafetySample';
import { NetworkSample } from './NetworkSample';
import { useOwnPreviewData } from './TipPreview';

// The hits a lesson's search shows before Show more.
export const SEARCH_RESULTS = 10;
// Typing settles this long before the search runs; while the list's own search is running the
// lesson's waits (the daemon runs one search at a time and would retire the list's), asking again
// this often.
const SEARCH_DEBOUNCE_MS = 400;
const SEARCH_WAIT_MS = 500;
// The rows lesson 18's list and lesson 19's two lists show.
const LIST_ROWS = 8;
const VIEW_ROWS = 5;
// The explorer's height in lesson 18: room for a level of years or months and a few emails.
const EXPLORER_PX = 520;
// Lesson 19 offers this many of the person's most frequent senders.
const SENDERS = 8;
const WALK = 400;
const CARD = 'rounded-xl border border-mail-border bg-mail-surface p-3.5';

/** The kinds of sample a lesson can carry (`sample` in src/data/tips.js). */
export const SEARCH_SAMPLES = new Set(['search', 'filters']);

// ---------- 15 and 16: search ----------

/** Whether the list's own search is running (the lesson's waits for it, before and after its targets). */
const listSearchRunning = () => useSearchStore.getState().isSearching;

/**
 * Opens search as the "/" shortcut does (useAppShortcuts `focusSearch`): its field, or the list's
 * Search button when the field is not shown. `filters`: then the Search Filters panel, once its
 * button is there (the panel renders a frame or two after the search opens); an open one stays open.
 */
export function openSearch({ filters = false } = {}) {
  const find = (id) => document.querySelector(`[data-testid="${id}"]`);
  const input = find('mail-search-input');
  if (input) input.focus();
  else find('mail-search-toggle')?.click();
  if (!filters) return;
  let tries = 0;
  const step = () => {
    const toggle = find('search-filters-toggle');
    if (toggle) {
      if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
      return;
    }
    tries += 1;
    if (tries < 30) requestAnimationFrame(step);
  };
  step();
}


/** Opens a hit in the app as the reader opens a message from elsewhere: its own account and folder. */
function openHit(email) {
  const accountId = email._accountId || email._srcAccountId;
  const mailbox = email._mailbox;
  if (!accountId || !mailbox || email.uid == null) return;
  const header = { ...email, _accountId: accountId, _mailbox: mailbox };
  Promise.resolve(useMailStore.getState().selectEmail(email.uid, email.source || 'server', mailbox,
    { accountId, mailbox, uid: email.uid, header })).catch(() => {});
}

/**
 * The list's search with this query and these filters, as the "/" key opens it: no view open, the
 * box filled in and the hits listed. In the List: the Explorer has no search box, so a person in
 * the Explorer gets the List for this search only (`searchInList`), their saved choice untouched,
 * and the Explorer back once the search is cleared.
 */
function openInListSearch(query, filters) {
  const views = useViewStore.getState();
  if (views.activeViewId) views.closeView();
  const search = useSearchStore.getState();
  search.setSearchFilters({ ...DEFAULT_SEARCH_FILTERS, ...filters });
  search.setSearchQuery(query);
  search.setSearchInList(true);
  void search.performSearch();
  // Once the list has drawn its search box (the list may have been the Explorer).
  setTimeout(() => openSearch(), 0);
}

/**
 * Lessons 15 and 16: a search box over the person's own mail. `withFilters`: the Search Filters'
 * fields under it (16). The tip's operator chips sit under the box; a click adds one to it.
 */
export function SearchSample({ tip, withFilters = false, readOnly = false }) {
  const t = useT();
  const [store] = useState(() => createSearchStore({ history: false, yieldTo: listSearchRunning }));
  const results = store((s) => s.searchResults);
  const active = store((s) => s.searchActive);
  const searching = store((s) => s.isSearching);
  const [tags, setTags] = useState([]);
  const [draft, setDraft] = useState('');
  const [filters, setFilters] = useState(() => ({ ...DEFAULT_SEARCH_FILTERS }));
  const inputRef = useRef(null);
  const data = useOwnPreviewData();
  const look = useOwnRowLook();
  const query = serializeTags(addTags(tags, commitText(draft)));
  useEffect(() => {
    if (readOnly) return undefined;
    let timer = null;
    const go = () => {
      if (listSearchRunning()) { timer = setTimeout(go, SEARCH_WAIT_MS); return; }
      const run = store.getState();
      run.setSearchFilters(filters);
      run.setSearchQuery(query);
      void run.performSearch();
    };
    timer = setTimeout(go, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [store, query, filters, readOnly]);
  // Leaving the lesson stops its search.
  useEffect(() => () => store.getState().clearSearch(), [store]);
  const submit = (event) => {
    event?.preventDefault?.();
    setTags(addTags(tags, commitText(draft)));
    setDraft('');
  };
  const addChip = (code) => {
    if (readOnly) return;
    setTags((now) => addTags(now, commitText(code)));
    inputRef.current?.focus();
  };
  const change = (key, value) => setFilters((now) => ({ ...now, [key]: value }));
  const patch = (next) => setFilters((now) => ({ ...now, ...next }));
  const shown = results.slice(0, SEARCH_RESULTS);
  const open = readOnly ? null : (email) => openHit(email);
  const more = () => { if (!readOnly) openInListSearch(query, withFilters ? filters : {}); };
  const chipList = tip.chips && (
    <>
      <p className="mt-3 mb-1.5 text-xs text-mail-text-muted">{t(withFilters ? 'tips.t16.chipsIntro' : 'tips.t15.chipsIntro')}</p>
      <ul className="m-0 p-0 list-none flex flex-wrap gap-1.5">
        {tip.chips.map((chip) => (
          <li key={chip.code}>
            <button type="button" data-testid="tip-chip" onClick={() => addChip(chip.code)} title={t('search.operators.addToSearch')}
              className="inline-flex items-baseline gap-1.5 rounded-md border border-mail-border bg-mail-bg px-2 py-0.5 text-xs text-left hover:border-mail-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent">
              {/* Each operator whole on its line: a long chip wraps between them, never inside a date. */}
              <code className="font-mono text-mail-text">{chip.code.split(' ').map((part, i) => (
                <React.Fragment key={i}>{i > 0 && ' '}<span className="whitespace-nowrap">{part}</span></React.Fragment>
              ))}</code>
              <span className="text-mail-text-muted">{t(chip.meaningKey)}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
  return (
    <div data-testid="lesson-search" data-kind={withFilters ? 'filters' : 'search'} className={`mb-3 ${CARD}`}>
      <p className="mb-2 text-[13px] font-semibold">{t(withFilters ? 'tips.t16.sampleIntro' : 'tips.t15.sampleIntro')}</p>
      <form onSubmit={submit}>
        <SearchTagInput tags={tags} onTagsChange={setTags} draft={draft} onDraftChange={setDraft} onSubmit={submit}
          inputRef={inputRef} inputTestId="lesson-search-input" label={t('search.searchEmails')} placeholder={t('search.searchEmails')}
          leading={<Search size={16} className={searching ? 'animate-pulse' : ''} />} />
      </form>
      {!withFilters && chipList}
      {withFilters && (
        <div data-testid="lesson-search-filters" className="mt-3 max-w-[22rem] rounded-xl border border-mail-border bg-mail-surface p-4">
          <h4 className="font-medium text-mail-text mb-3 flex items-center gap-2"><Filter size={14} />{t('search.searchFilters')}</h4>
          <SearchFilterFields filters={filters} onFilterChange={change} onSetFilters={patch} />
        </div>
      )}
      {withFilters && chipList}
      <div className="mt-3">
        {!active && <p data-testid="lesson-search-idle" className="text-[13px] text-mail-text-muted">{t('tips.t15.typeHint')}</p>}
        {active && !shown.length && (
          <p data-testid="lesson-search-none" className="text-[13px] text-mail-text-muted">
            {t(searching ? 'search.searchingLocalCacheArchivedEmails' : 'list.noResultsFound')}
          </p>
        )}
        {active && shown.length > 0 && (
          <>
            <MiniWindow data-testid="lesson-search-results" data={data} layout="list" look={look} rowsPx={shown.length * look.height}
              count={results.length} title={t('list.searchResults')} live>
              {shown.map((email) => <SampleRow key={emailKey(email)} email={email} look={look} onPick={open} />)}
            </MiniWindow>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <Button variant="secondary" size="sm" data-testid="lesson-search-more" onClick={more}>{t('tips.t15.showMore')}</Button>
              <span className="text-xs text-mail-text-muted">{t('tips.t15.openHint')}</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------- 18: the explorer ----------

/**
 * Lesson 18: the person's mailbox with the list toolbar's own mode controls. List shows the
 * newest rows (Timeline: a header on each month); Explorer is the real one, Year, Month and the
 * emails with the path above them. Everything stays in the sample, starting from the person's
 * own settings and following the option cards below it.
 */
export function ExplorerSample() {
  const t = useT();
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const accountId = useMailStore((s) => s.activeAccountId);
  const activeMailbox = useMailStore((s) => s.activeMailbox);
  const data = useOwnPreviewData();
  const look = useOwnRowLook();
  const listView = useSettingsStore((s) => s.emailListView);
  const storedGrouping = useSettingsStore((s) => s.explorerGrouping);
  const storedDepth = useSettingsStore((s) => s.explorerDateDepth);
  const storedTimeline = useSettingsStore((s) => s.listTimelineVisible);
  const [mode, setMode] = useState(listView);
  const [grouping, setGrouping] = useState(storedGrouping);
  const [depth, setDepth] = useState(storedDepth);
  const [timeline, setTimeline] = useState(storedTimeline);
  const [path, setPath] = useState([]);
  const [selected, setSelected] = useState(null);
  const [checked, setChecked] = useState(() => new Set());
  // The option cards below set the real settings: the sample follows them.
  useEffect(() => { setMode(listView); }, [listView]);
  useEffect(() => { setDepth(storedDepth); }, [storedDepth]);
  const emails = useMemo(() => {
    const own = (sortedEmails || []).filter(Boolean);
    return own.length ? own : data.emails;
  }, [sortedEmails, data.emails]);
  const explorerContext = useMemo(() => ({ activeAccountId: accountId, activeMailbox }), [accountId, activeMailbox]);
  const pick = (email) => setSelected(emailKey(email));
  const setSelection = (rows, on) => setChecked((now) => {
    const next = new Set(now);
    for (const email of rows) { if (on) next.add(emailKey(email)); else next.delete(emailKey(email)); }
    return next;
  });
  const rows = emails.slice(0, LIST_ROWS);
  const buckets = timeline ? monthBuckets(rows.map((email) => ({ email }))) : [];
  const headers = firstRowOfMonth(buckets);
  const bucketAt = (index) => buckets.find((bucket) => bucket.firstIndex === index);
  return (
    <div data-testid="lesson-explorer" className="mb-3 rounded-[10px] border border-mail-border overflow-hidden bg-mail-bg text-mail-text text-left">
      <div className="flex items-center gap-1.5 px-3 h-9 bg-mail-surface text-[13px] font-semibold">
        <span className="truncate min-w-0">{t('sidebar.inbox')}</span>
        <small className="flex-none font-normal text-mail-text-muted">{emails.length}</small>
      </div>
      <div className="mail-list-toolbar" role="toolbar" aria-label={t('workspace.listControls')}>
        {mode === 'list' && <TimelineToggle on={timeline} onToggle={() => setTimeline((on) => !on)} />}
        <ListViewSwitch explorer={mode === 'explorer'} onList={() => setMode('list')} onExplorer={() => setMode('explorer')} />
      </div>
      {mode === 'explorer' ? (
        <div className="flex flex-col" style={{ height: EXPLORER_PX }}>
          <ExplorerView emails={emails} context={explorerContext} rootLabel={t('sidebar.inbox')} sample
            selectedEmailId={selected} selectedEmailIds={checked} getSelectionKey={emailKey} onSetSelection={setSelection}
            onSelectEmail={pick} rowHeight={look.height}
            groupingOverride={grouping} onGroupingChange={(next) => { setGrouping(next); setPath([]); }}
            dateDepthOverride={depth} onDateDepthChange={(next) => { setDepth(next); setPath([]); }}
            pathOverride={path} onPathChange={setPath}
            renderEmail={(email) => <SampleRow email={email} look={look} selected={selected === emailKey(email)} onPick={pick} />} />
        </div>
      ) : (
        <div data-testid="lesson-explorer-list" className="flex flex-col">
          {rows.map((email, index) => (
            <React.Fragment key={emailKey(email)}>
              {headers.has(index) && <MonthHeader bucket={bucketAt(index)} />}
              <SampleRow email={email} look={look} selected={selected === emailKey(email)} onPick={pick} />
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- 19: views ----------

const senderOf = (email) => {
  const from = Array.isArray(email?.from) ? email.from[0] : email?.from;
  return { address: String(from?.address || '').trim().toLowerCase(), name: String(from?.name || '').trim() };
};
const textOf = (email) => [email?.subject, email?.snippet, email?.previewText, senderOf(email).name, senderOf(email).address]
  .filter((part) => typeof part === 'string').join('\n').toLocaleLowerCase();

/**
 * Whether a view definition (viewDefFromSearch's) holds a message, as the sample shows it: its
 * sender, attachments, star and words. A definition that asks for nothing holds nothing. The real
 * view is decided by the daemon over the search index; this only draws the sample.
 */
export function sampleViewHolds(email, def, tagIdsOf = null) {
  if (!viewDefNamesSomething(def)) return false;
  const word = String(def.query || '').trim().toLocaleLowerCase();
  if (def.sender) {
    const { address, name } = senderOf(email);
    const wanted = String(def.sender).toLocaleLowerCase();
    if (!address.includes(wanted) && !name.toLocaleLowerCase().includes(wanted)) return false;
  }
  if (def.hasAttachments && !email?.hasAttachments) return false;
  if (def.starred && !(email?.flags || []).includes('\\Flagged')) return false;
  if (word && !textOf(email).includes(word)) return false;
  if (def.unread && (email?.flags || []).includes('\\Seen')) return false;
  const at = Math.floor(new Date(email?.date || 0).getTime() / 1000);
  if (def.dateFrom != null && !(at >= def.dateFrom)) return false;
  if (def.dateTo != null && !(at <= def.dateTo)) return false;
  if (def.tags?.length) {
    const own = tagIdsOf?.(email) || [];
    if (!def.tags.every((id) => own.includes(id))) return false;
  }
  return true;
}

/**
 * Whether a view definition (viewDefFromSearch's) names at least one condition. One that names
 * none (a word made only of operators a view has no home for: `to:`, `subject:`, `in:`, `-word`,
 * a tag nobody has) is every message to the daemon, so the sample never makes it.
 */
export function viewDefNamesSomething(def) {
  return !!(def && (def.sender || def.hasAttachments || def.starred || String(def.query || '').trim()
    || def.unread || def.tags?.length || def.dateFrom != null || def.dateTo != null));
}

/** The person's most frequent senders in their newest mail, each `{ address, name, count }`. */
function frequentSenders(emails) {
  const tally = new Map();
  for (const email of emails.slice(0, WALK)) {
    const { address, name } = senderOf(email);
    if (!address) continue;
    const entry = tally.get(address) || { address, name: name || address, count: 0 };
    entry.count += 1;
    tally.set(address, entry);
  }
  return [...tally.values()].sort((a, b) => b.count - a.count || compareNames(a.name, b.name)).slice(0, SENDERS);
}

const KINDS = [['sender', 'tips.t19.bySender'], ['attachments', 'search.hasAttachments'], ['word', 'tips.t19.byWord'], ['starred', 'search.starred']];

/** One list of lesson 19's sample: the inbox or the view, its newest rows, inert. */
function ViewList({ testId, title, emails, total, data, look, note = null }) {
  const t = useT();
  const shown = emails.slice(0, VIEW_ROWS);
  const emptyPx = 64;
  return (
    <div className="min-w-0">
      <MiniWindow data-testid={testId} data={data} layout="list" look={look} title={title} count={total}
        rowsPx={shown.length ? shown.length * look.height : emptyPx}>
        {shown.length ? shown.map((email) => <SampleRow key={emailKey(email)} email={email} look={look} />) : (
          <p className="m-0 px-3 py-3 text-xs text-mail-text-muted" style={{ height: emptyPx }}>{t('tips.t19.noneMatch')}</p>
        )}
      </MiniWindow>
      {note && <p className="mt-1.5 text-xs text-mail-text-muted">{note}</p>}
    </div>
  );
}

/**
 * Lesson 19: build a view in the sample. Pick what it holds (one of the person's own senders,
 * attachments, a word or starred); the inbox shows without that mail (Hide view mail, on and off
 * in the sample) and the view's own list beside it. Make this view creates it for real and Hide it
 * from my inbox turns the real Hide view mail on for it. `onOpenSettings`: the plans, past the
 * free plan's limit.
 */
export function ViewSample({ readOnly = false, onOpenSettings = null }) {
  const t = useT();
  const pa = usePrivateAttr();
  const privateInput = usePrivateInputClass();
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const premium = useSettingsStore((s) => hasPremiumAccess(s.billingProfile));
  const viewsHidden = useSettingsStore((s) => !!s.sidebarHidden?.views);
  const data = useOwnPreviewData();
  const look = rowLook('compact', useSettingsStore((s) => s.listDensity), 0);
  const own = useMemo(() => (sortedEmails || []).filter(Boolean), [sortedEmails]);
  // An empty mailbox shows the sample's cast, and nothing of theirs is made into a real view.
  const emails = own.length ? own : data.emails;
  const senders = useMemo(() => frequentSenders(emails), [emails]);
  const [kind, setKind] = useState('sender');
  const [picked, setPicked] = useState(null);
  const [word, setWord] = useState('');
  const [hide, setHide] = useState(true);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(null);
  const [hidden, setHidden] = useState(false);
  const sender = senders.find((entry) => entry.address === picked) || senders[0] || null;
  const query = kind === 'sender' ? (sender ? `from:${sender.address}` : '')
    : kind === 'attachments' ? 'has:attachment' : kind === 'starred' ? 'is:starred' : word.trim();
  const tags = useTagStore((s) => s.tags);
  const def = useMemo(() => viewDefFromSearch(query, tags || []), [query, tags]);
  const named = viewDefNamesSomething(def);
  const held = useMemo(() => {
    const { tagIdsFor } = useTagStore.getState();
    const tagIdsOf = (email) => tagIdsFor(email, { accountId: email?._accountId, mailbox: email?._mailbox });
    return emails.filter((email) => sampleViewHolds(email, def, tagIdsOf));
  }, [emails, def]);
  const inbox = useMemo(() => (hide ? emails.filter((email) => !held.includes(email)) : emails), [emails, held, hide]);
  const name = kind === 'sender' ? (sender?.name || sender?.address || '') : kind === 'word' ? word.trim() : t(KINDS.find(([k]) => k === kind)[1]);
  // A view must name something: one that names nothing is every message to the daemon.
  const ready = !!query && !!name && named && own.length > 0;
  // A new pick is a new view to make.
  const choose = (next) => { setKind(next); setMade(null); setHidden(false); };
  const make = async () => {
    if (readOnly || busy || !ready) return;
    const view = {
      id: globalThis.crypto?.randomUUID?.() || `view-${Date.now()}`,
      name, icon: 'tag', position: 0, builtin: null, def,
    };
    setBusy(true);
    try {
      const reply = await useViewStore.getState().createView(view, premium);
      setMade(reply?.ok ? { status: 'made', id: view.id } : { status: reply?.reason === 'limit' ? 'limit' : 'failed' });
    } catch {
      setMade({ status: 'failed' });
    } finally {
      setBusy(false);
    }
  };
  // Hide view mail for this view: one more of the views picked to hide (kept while the setting is
  // off), or the only one when none was ever picked (null would be every view, the starters too);
  // a folder's or account's own pick takes it too, as that pick decides there.
  const hideIt = () => {
    if (readOnly || made?.status !== 'made') return;
    const s = useSettingsStore.getState();
    const id = made.id;
    const plus = (ids) => [...new Set([...(ids || []), id])];
    if (Array.isArray(s.hideViewMailViews)) s.setHideViewMailViews(plus(s.hideViewMailViews));
    else if (!s.hideViewMail) s.setHideViewMailViews([id]);
    const accountId = useMailStore.getState().activeAccountId;
    if (accountId && Array.isArray(s.hideViewMailByAccount?.[accountId])) s.setHideViewMailForAccount(accountId, plus(s.hideViewMailByAccount[accountId]));
    if (accountId && Array.isArray(s.hideViewMailByMailbox?.[accountId]?.INBOX)) {
      s.setHideViewMailForMailbox(accountId, 'INBOX', plus(s.hideViewMailByMailbox[accountId].INBOX));
    }
    s.setHideViewMail(true);
    setHidden(true);
  };
  const seePremium = () => {
    if (readOnly) return;
    onOpenSettings?.({ tab: 'billing' });
  };
  const chip = (on) => `inline-flex items-center px-2.5 py-1 rounded-full border text-[12.5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent
    ${on ? 'border-mail-accent bg-mail-accent-tint text-mail-accent-text font-semibold' : 'border-mail-border text-mail-text hover:border-mail-border-strong'}`;
  const field = `${privateInput} px-2.5 py-1 bg-mail-bg border border-mail-border rounded-lg text-[13px] text-mail-text focus:border-mail-accent focus:outline-none`;
  return (
    <div data-testid="lesson-views" className={`mb-4 ${CARD}`}>
      <p className="mb-2 text-[13px] font-semibold">{t('tips.t19.buildIntro')}</p>
      <div className="mb-2 flex flex-wrap gap-1.5" role="group" aria-label={t('tips.t19.buildIntro')}>
        {KINDS.map(([id, key]) => (
          <button key={id} type="button" data-testid="lesson-view-kind" data-kind={id} aria-pressed={kind === id}
            className={chip(kind === id)} onClick={() => choose(id)}>{t(key)}</button>
        ))}
      </div>
      {kind === 'sender' && senders.length > 0 && (
        <label className="mb-3 flex items-center gap-2 text-xs text-mail-text-muted">
          {t('tips.t19.senderLabel')}
          <select data-testid="lesson-view-sender" value={sender?.address || ''} className={field}
            onChange={(event) => { setPicked(event.target.value); setMade(null); setHidden(false); }}>
            {senders.map((entry) => (
              <option key={entry.address} value={entry.address}>{pa(entry.name, 'name')} ({entry.count})</option>
            ))}
          </select>
        </label>
      )}
      {kind === 'word' && (
        <label className="mb-3 flex items-center gap-2 text-xs text-mail-text-muted">
          {t('tips.t19.wordLabel')}
          <input data-testid="lesson-view-word" type="text" value={word} placeholder={t('tips.t19.wordPlaceholder')} className={field}
            onChange={(event) => { setWord(event.target.value); setMade(null); setHidden(false); }} />
        </label>
      )}
      {kind === 'word' && word.trim() && !named && (
        <p data-testid="lesson-view-empty" role="status" className="-mt-1.5 mb-3 text-xs text-mail-text-muted">{t('tips.t19.namesNothing')}</p>
      )}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button type="button" data-testid="lesson-view-hide" aria-pressed={hide} onClick={() => setHide((on) => !on)}
          className={`mail-toolbar-button border border-mail-border ${hide ? 'is-active' : ''}`} title={t('list.hideViewMail')}>
          <EyeOff size={14} aria-hidden="true" /><span>{t('list.hideViewMail')}</span>
        </button>
        <span className="text-xs text-mail-text-muted">{t(hide ? 'tips.t19.hideOn' : 'tips.t19.hideOff', { count: held.length })}</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <ViewList testId="lesson-view-inbox" title={t('sidebar.inbox')} emails={inbox} total={inbox.length} data={data} look={look} />
        {/* A sender's name or a typed word is masked as the list masks it; a condition's name is the app's. */}
        <ViewList testId="lesson-view-list" emails={held} total={held.length} data={data} look={look}
          title={!name ? t('tips.t19.viewUnnamed') : kind === 'sender' ? <Private kind="name">{name}</Private> : kind === 'word' ? <Private kind="text">{name}</Private> : name} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" data-testid="lesson-view-make" disabled={!ready || busy || made?.status === 'made'} onClick={make}>
          {t('tips.t19.make')}
        </Button>
        {made?.status === 'made' && (
          <Button variant="secondary" size="sm" data-testid="lesson-view-hide-inbox" disabled={hidden} onClick={hideIt}>
            <EyeOff size={14} aria-hidden="true" />{t('tips.t19.hideIt')}
          </Button>
        )}
      </div>
      {made?.status === 'made' && (
        <p data-testid="lesson-view-made" role="status" className="mt-2 text-[13px] text-mail-success">{t(hidden ? 'tips.t19.hiddenDone' : viewsHidden ? 'tips.t19.madeHidden' : 'tips.t19.made')}</p>
      )}
      {made?.status === 'failed' && <p role="alert" className="mt-2 text-[13px] text-mail-danger">{t('tips.t19.failed')}</p>}
      {made?.status === 'limit' && (
        <div data-testid="lesson-view-limit" role="status" className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-mail-accent/30 bg-mail-accent-tint/40 px-3.5 py-2.5 text-[13px]">
          <Sparkles size={15} aria-hidden="true" className="flex-none text-mail-accent-text" />
          <span className="flex-1 min-w-[12rem]">{t('views.limitReached', { max: MAX_FREE_VIEWS })}</span>
          {onOpenSettings && <Button variant="secondary" size="sm" onClick={seePremium}>{t('tips.seePremium')}</Button>}
        </div>
      )}
    </div>
  );
}

/** A lesson's live sample by its `sample` kind (src/data/tips.js); none for a lesson without one. */
export function LessonSample({ tip, readOnly = false, onOpenSettings = null }) {
  switch (tip.sample) {
    case 'search': return <SearchSample tip={tip} readOnly={readOnly} />;
    case 'filters': return <SearchSample tip={tip} withFilters readOnly={readOnly} />;
    case 'explorer': return <ExplorerSample />;
    case 'views': return <ViewSample readOnly={readOnly} onOpenSettings={onOpenSettings} />;
    case 'keep': return <KeepSample readOnly={readOnly} />;
    case 'groups': return <GroupsSample readOnly={readOnly} />;
    case 'safety': return <SafetySample readOnly={readOnly} onOpenSettings={onOpenSettings} />;
    case 'network': return <NetworkSample readOnly={readOnly} />;
    default: return null;
  }
}
