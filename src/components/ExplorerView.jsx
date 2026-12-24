import { ExplorerCollection, ExplorerRow, GroupCell } from './ui/primitives.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Folder, MessagesSquare, MoreHorizontal, Search, X } from 'lucide-react';
import { buildExplorerTree, resolveExplorerPath } from '../utils/explorer';
import { useSettingsStore } from '../stores/settingsStore';
import { useMailStore } from '../stores/mailStore';
import { getLocale, useT } from '../i18n';
import { formatEmailDate } from '../utils/dateFormat';
import { displayText } from '../utils/bidiText';
import { backfillTrackerVerdicts } from '../services/rowVerdicts';
import { filterUnread } from '../utils/emailParser';
import { useAnchoredVirtualizer } from '../hooks/emailList/useAnchoredVirtualizer';
import { usePrivateAttr, usePrivacyActive } from '../hooks/usePrivacy';
import '../styles/explorer.css';

const EMPTY_PATH = Object.freeze([]);
const EMPTY_CONTEXT = Object.freeze({});
const isUnread = email => !email.flags?.includes('\\Seen');
// FNV-1a, base 36: a short tag that tells keys apart without spelling one out.
const keyTag = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};

// What privacy mode masks in a group's [label, detail], by group kind. A date
// group names no one.
const GROUP_PRIVACY = { sender: ['name', 'email'], conversation: ['text', 'text'], field: ['text', null] };

function GroupCheckbox({ emails, selectedEmailIds, getSelectionKey, onSetSelection, label }) {
  const ref = useRef(null);
  const checked = emails.length > 0 && emails.every(email => selectedEmailIds.has(getSelectionKey(email)));
  const mixed = !checked && emails.some(email => selectedEmailIds.has(getSelectionKey(email)));
  useEffect(() => { if (ref.current) ref.current.indeterminate = mixed; }, [mixed]);
  return <input ref={ref} type="checkbox" className="custom-checkbox" aria-label={label}
    aria-checked={mixed ? 'mixed' : checked} checked={checked} disabled={!emails.length} onChange={event => onSetSelection(emails, event.target.checked)} />;
}

export function ExplorerView({
  emails, conversationEmails = emails, context = EMPTY_CONTEXT, rootLabel,
  unreadOnly = false, selectedEmailId = null, unreadKeep = null, selectedEmailIds, getSelectionKey, onSetSelection,
  onShown, renderMailGrid, renderEmail, onSelectEmail, onOpenThread, onSearchMailbox, hasOpenThread = false, onThreadsChanged,
  partial = false, hasMore = false, loadingMore = false, loading = false, onLoadMore,
  rowHeight = 56, searchActive = false, groupingOverride = null, fieldGroup = null, onGroupingChange = null,
  dateDepthOverride = null, onDateDepthChange = null, pathOverride = null, onPathChange = null, sample = false,
}) {
  const t = useT();
  const pa = usePrivateAttr();
  // A sender group's key holds the address, so while masking the DOM gets a
  // tag of it instead: distinct per key (filler would make two senders of
  // the same length look alike to the focus check below), never the text.
  const masking = usePrivacyActive();
  const domKey = useCallback(key => (masking ? `k${keyTag(String(key))}` : String(key)), [masking]);
  const storedGrouping = useSettingsStore(s => s.explorerGrouping);
  // A saved view brings its own grouping, and a change made inside it goes
  // back to the view (`onGroupingChange`), never to the settings store:
  // closing the view would strand the reader in a grouping they never picked.
  const grouping = groupingOverride || storedGrouping;
  // A lesson's sample (`sample`) holds its own depth and path too, and changes nothing outside it:
  // no setting, no remembered path, no j/k from the list and no verdict backfill.
  const storedDepth = useSettingsStore(s => s.explorerDateDepth);
  const dateDepth = dateDepthOverride || storedDepth;
  const setStoredGrouping = useSettingsStore(s => s.setExplorerGrouping);
  const setGrouping = onGroupingChange || setStoredGrouping;
  const setStoredDepth = useSettingsStore(s => s.setExplorerDateDepth);
  const setDateDepth = onDateDepthChange || setStoredDepth;
  const setStoredPath = useSettingsStore(s => s.setExplorerPath);
  const setPath = onPathChange ? (_scope, next) => onPathChange(next) : setStoredPath;
  const scope = JSON.stringify([context.activeAccountId, context.activeMailbox, context.viewMode,
    context.unifiedInbox, context.mailboxScope?.paths, grouping, dateDepth, searchActive,
    // An account group is its own list: appended only when set, so paths remembered before groups keep their key.
    ...(context.unifiedGroup ? [context.unifiedGroup] : [])]);
  const storedPath = useSettingsStore(s => s.explorerPaths[scope] || EMPTY_PATH);
  const rememberedPath = pathOverride || storedPath;
  const locale = getLocale();
  const tree = useMemo(() => buildExplorerTree(emails, { grouping, dateDepth, locale, context, conversationEmails, includeThreads: hasOpenThread, fieldGroup }),
    [emails, grouping, dateDepth, locale, context, conversationEmails, hasOpenThread, fieldGroup]);
  useEffect(() => { if (tree.threads.size) onThreadsChanged?.(tree.threads); }, [tree, onThreadsChanged]);
  const { node, breadcrumbs, path } = resolveExplorerPath(tree, rememberedPath);
  const location = JSON.stringify([scope, path]);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsId = React.useId();
  const [search, setSearch] = useState({ location: '', value: '' });
  const query = search.location === location ? search.value : '';
  const normalizedQuery = query.trim().toLocaleLowerCase();
  // The list's Unread cut, keeps included: the open message and the ones read
  // this filter session stay on screen, or reading one takes it away.
  const unreadCut = useCallback(rows => filterUnread(rows, unreadOnly, selectedEmailId, getSelectionKey, unreadKeep),
    [unreadOnly, selectedEmailId, getSelectionKey, unreadKeep]);
  const visibleEmails = useMemo(() => unreadCut(node.emails).filter(email => !normalizedQuery
    || [email.subject, email.from?.name, email.from?.address, email.snippet]
      .some(text => typeof text === 'string' && text.toLocaleLowerCase().includes(normalizedQuery))),
  [node, unreadCut, normalizedQuery]);

  React.useLayoutEffect(() => {
    onShown?.({ rows: visibleEmails, scope: location + normalizedQuery });
  }, [onShown, visibleEmails, location, normalizedQuery]);
  const showGroups = !normalizedQuery && node.children.length > 0;
  const entries = useMemo(() => showGroups
    ? node.children.map(group => ({ group, emails: unreadCut(group.emails) }))
      .filter(entry => entry.emails.length)
    : visibleEmails.map(email => ({ email })), [showGroups, node, unreadCut, visibleEmails]);
  const scrollRef = useRef(null);
  const rootRef = useRef(null);
  const focusAnchor = useRef(null);
  const focusAfterNavigation = useRef(false);
  const itemHeight = showGroups ? 64 : rowHeight;
  const virtualized = entries.length > 60;
  const getItemKey = useCallback(index => entries[index]?.group?.id || getSelectionKey(entries[index].email), [entries, getSelectionKey]);
  // It places the rows of a short list too, which are drawn in the page's own flow: they are as high,
  // so what is read keeps its place there as well.
  const virtualizer = useAnchoredVirtualizer({ count: entries.length, getScrollElement: () => scrollRef.current,
    estimateSize: () => itemHeight, getItemKey, overscan: 5 }, {
    scope: JSON.stringify([location, normalizedQuery, unreadOnly]),
    // A sender or a conversation that gets mail goes to the top: another row then, not followed there.
    rowId: index => {
      const { group } = entries[index];
      return group ? `${group.id} ${+(group.lastDate || 0)}` : getItemKey(index);
    },
  });
  const flowStyle = virtualized ? undefined : { marginTop: virtualizer.options?.paddingStart };
  const items = virtualized ? virtualizer.getVirtualItems()
    : entries.map((_, index) => ({ index, key: getItemKey(index) }));

  function focusProps(index) {
    const key = getItemKey(index);
    const remember = () => { focusAnchor.current = { key, index }; };
    return { 'data-explorer-index': index, 'data-explorer-key': domKey(key),
      onClickCapture: remember, onFocusCapture: remember };
  }

  const navigate = (next, focus = false) => { focusAfterNavigation.current = focus; setPath(scope, next); };
  useEffect(() => {
    focusAnchor.current = null;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    if (focusAfterNavigation.current) {
      (rootRef.current?.querySelector('[data-testid="explorer-back"]')
        || rootRef.current?.querySelector('.explorer-crumb[aria-current="location"]'))?.focus();
      focusAfterNavigation.current = false;
    }
  }, [location]);
  useEffect(() => { virtualizer.measure(); }, [virtualizer, itemHeight]);

  // A message body may arrive after keyboard navigation has already scrolled.
  // Opening its reader then shrinks a stacked pane; reveal the still-focused
  // row again using the new bounds, without moving focus from another control.
  useEffect(() => {
    const root = rootRef.current;
    let frame;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const focused = document.activeElement;
        if (root.contains(focused) && focused.closest('[data-explorer-index]')) {
          focused.scrollIntoView?.({ block: 'nearest' });
        }
      });
    });
    observer.observe(root);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);

  // App-level j/k is routed here while Explorer owns the list, so it cannot
  // open a message hidden in a different group. Native arrows work locally.
  const step = useCallback(delta => {
    if (!entries.length) return;
    const anchor = focusAnchor.current;
    const current = anchor ? entries.findIndex((_, index) => getItemKey(index) === anchor.key) : -1;
    // A read message can disappear immediately in Unread. Its successor then
    // occupies its previous index, so advancing must not skip that successor.
    const next = current >= 0 ? current + delta : anchor ? anchor.index + (delta < 0 ? -1 : 0) : 0;
    const index = Math.max(0, Math.min(entries.length - 1, next));
    const key = getItemKey(index);
    focusAnchor.current = { key, index };
    if (virtualized) virtualizer.scrollToIndex(index);
    const entry = entries[index];
    if (entry.email) onSelectEmail?.(entry.email);
    requestAnimationFrame(() => {
      const target = rootRef.current?.querySelector(`[data-explorer-index="${index}"]`);
      if (target?.dataset.explorerKey !== domKey(key)) return;
      const focusTarget = target?.querySelector('[data-testid="explorer-group-open"]') || target;
      focusTarget?.focus({ preventScroll: true });
      focusTarget?.scrollIntoView?.({ block: 'nearest' });
    });
  }, [entries, getItemKey, virtualized, virtualizer, onSelectEmail, domKey]);
  useEffect(() => {
    if (sample) return undefined;
    const handle = event => step(event.detail);
    window.addEventListener('mailvault:explorer-step', handle);
    return () => window.removeEventListener('mailvault:explorer-step', handle);
  }, [step, sample]);

  useEffect(() => {
    let timer;
    const scan = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (showGroups || sample) return;
        const visible = virtualized ? virtualizer.getVirtualItems().map(item => entries[item.index]?.email).filter(Boolean)
          : visibleEmails.slice(0, 60);
        backfillTrackerVerdicts(visible, useMailStore.getState());
      }, 400);
    };
    scan();
    const scroll = scrollRef.current;
    scroll?.addEventListener('scroll', scan, { passive: true });
    return () => { clearTimeout(timer); scroll?.removeEventListener('scroll', scan); };
  }, [showGroups, virtualized, virtualizer, entries, visibleEmails, sample]);

  const unreadCount = visibleEmails.filter(isUnread).length;
  const vaultCount = visibleEmails.filter(email => email.isArchived).length;
  const groupLabel = group => group.id === tree.id ? rootLabel
    : GROUP_PRIVACY[group.kind] ? pa(group.label, GROUP_PRIVACY[group.kind][0]) : group.label;
  const groupDetail = group => (GROUP_PRIVACY[group.kind]?.[1] ? pa(group.detail, GROUP_PRIVACY[group.kind][1]) : group.detail);

  return <section ref={rootRef} data-testid="explorer-view" data-grouping={grouping} className="mail-explorer"
    aria-label={t('explorer.name')} onKeyDown={event => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); step(event.key === 'ArrowDown' ? 1 : -1); }
      if (event.key === 'ArrowLeft' && event.altKey && path.length) { event.preventDefault(); navigate(path.slice(0, -1), true); }
      if (event.key === 'Enter' && event.target.hasAttribute('data-explorer-index')) {
        const email = entries[Number(event.target.dataset.explorerIndex)]?.email;
        if (email) { event.preventDefault(); onSelectEmail?.(email); }
      }
    }}>
    <nav className="explorer-breadcrumbs" aria-label={t('explorer.path')}>
      {path.length > 0 && <button type="button" data-testid="explorer-back" data-nav-back="" className="mail-toolbar-button"
        aria-label={t('explorer.back')} onClick={event => navigate(path.slice(0, -1), event.detail === 0)}><ArrowLeft size={16} /></button>}
      {breadcrumbs.map((group, index) => <React.Fragment key={group.id}>
        {index > 0 && <ChevronRight size={12} className="shrink-0 text-mail-text-muted" aria-hidden="true" />}
        <button type="button" className="explorer-crumb" aria-current={index === breadcrumbs.length - 1 ? 'location' : undefined}
          onClick={event => navigate(path.slice(0, index), event.detail === 0)} title={groupLabel(group)} dir="auto">{displayText(groupLabel(group))}</button>
      </React.Fragment>)}
      <button type="button" data-testid="explorer-options" className="mail-toolbar-button explorer-options-toggle"
        aria-label={t('sidebar.more')} title={t('sidebar.more')} aria-expanded={optionsOpen} aria-controls={optionsId}
        onClick={() => setOptionsOpen(open => !open)}><MoreHorizontal size={16} /></button>
    </nav>
    {/* Browse by and Date detail: set once, so behind More at the end of the path, not a row. */}
    <div id={optionsId} className="explorer-controls" hidden={!optionsOpen}>
      <label>{t('explorer.browseBy')}<select data-testid="explorer-grouping" aria-label={t('explorer.browseBy')}
        value={grouping} onChange={event => setGrouping(event.target.value)}>
        <option value="date">{t('explorer.date')}</option><option value="sender">{t('explorer.sender')}</option>
        <option value="conversation">{t('explorer.conversation')}</option>
        {fieldGroup?.value && <option value={fieldGroup.value}>{fieldGroup.label}</option>}
      </select></label>
      <label>{t('explorer.dateDepth')}<select aria-label={t('explorer.dateDepth')} value={dateDepth} onChange={event => setDateDepth(event.target.value)}>
        <option value="month">{t('explorer.month')}</option><option value="day">{t('explorer.day')}</option>
      </select></label>
    </div>
    <div className="explorer-search">
      <Search size={14} aria-hidden="true" />
      <input type="search" data-testid="explorer-search" aria-label={t('explorer.searchGroup')} placeholder={t('explorer.searchGroup')}
        value={query} onChange={event => setSearch({ location, value: event.target.value })} />
      {query && <button type="button" className="mail-toolbar-button" aria-label={t('explorer.clearSearch')}
        onClick={() => setSearch({ location, value: '' })}><X size={14} /></button>}
      {onSearchMailbox && <button type="button" className="explorer-mailbox-search" onClick={onSearchMailbox}>{t('explorer.searchMailbox')}</button>}
    </div>
    <div className="explorer-summary">
      <GroupCheckbox emails={visibleEmails} selectedEmailIds={selectedEmailIds} getSelectionKey={getSelectionKey}
        onSetSelection={onSetSelection} label={t('explorer.selectVisible')} />
      <span aria-live="polite">{showGroups && <>{t('explorer.groupCount', { count: entries.length })} · </>}
        {t(normalizedQuery ? 'explorer.matches' : 'common.emailCount', { count: visibleEmails.length })}
        {unreadCount > 0 && <> · {t('explorer.unreadCount', { count: unreadCount })}</>}</span>
      {node.thread && onOpenThread && <button type="button" data-testid="explorer-open-thread" className="explorer-mailbox-search"
        onClick={() => onOpenThread(node.thread)}>{t('explorer.openThread')}</button>}
    </div>
    <div ref={scrollRef} data-testid="explorer-scroll" className="explorer-scroll" style={{ overflowAnchor: 'none' }}>
      <div style={flowStyle}>
      {entries.length === 0 ? <p data-testid="explorer-empty" className="explorer-empty">
        {t(loading ? 'explorer.loading' : normalizedQuery ? 'explorer.noMatches' : unreadOnly ? 'explorer.noUnread' : 'explorer.empty')}</p>
        : !showGroups && renderMailGrid ? renderMailGrid(entries, getItemKey, focusProps, virtualized ? virtualizer : undefined)
        : <ExplorerCollection className={GroupCell ? 'ios-mail ios-explorer' : undefined} data-compact={GroupCell ? '' : undefined} aria-label={t('explorer.name')} style={virtualized ? { height: virtualizer.getTotalSize(), position: 'relative' } : undefined}>
          {items.map(item => {
            const entry = entries[item.index];
            const group = entry.group;
            const selected = group && entry.emails.every(email => selectedEmailIds.has(getSelectionKey(email)));
            const props = { ...focusProps(item.index),
              style: virtualized ? { position: 'absolute', top: 0, left: 0, width: '100%', height: item.size, transform: `translateY(${item.start}px)` }
                : !group ? { position: 'relative', height: rowHeight } : undefined };
            if (ExplorerRow !== 'div') Object.assign(props, { id: item.key, textValue: group ? groupLabel(group) : displayText(entry.email.subject || t('common.noSubject')) });
            if (!group) return <ExplorerRow key={item.key} {...props} tabIndex={-1}>{renderEmail(entry.email)}</ExplorerRow>;
            const GroupIcon = group.thread ? MessagesSquare : Folder;
            return <ExplorerRow key={item.key} {...props} data-testid="explorer-group-row" data-label={groupLabel(group)} data-detail={groupDetail(group)}
              data-selected={selected || undefined} className="explorer-group-row">
              <GroupCheckbox emails={entry.emails} selectedEmailIds={selectedEmailIds} getSelectionKey={getSelectionKey}
                onSetSelection={onSetSelection} label={t('explorer.selectGroup', { name: groupLabel(group) })} />
              <button type="button" data-testid="explorer-group-open" className="explorer-group-open"
                aria-label={t('explorer.openGroup', { name: groupLabel(group) })}
                onClick={event => navigate([...path, group.id], event.detail === 0)}>
                {GroupCell ? <GroupCell title={displayText(groupLabel(group))} messages={entry.emails}
                  detail={group.detail ? displayText(groupDetail(group)) : t('common.emailCount', { count: entry.emails.length })}
                  date={group.lastDate} icon={<GroupIcon size={15} aria-hidden="true" />} /> : <>
                <GroupIcon size={20} className="shrink-0 text-mail-text-muted" aria-hidden="true" />
                <span className="explorer-group-copy"><span className="explorer-group-name" dir="auto" title={groupLabel(group)}>{displayText(groupLabel(group))}</span>
                  <span className="explorer-group-meta">{group.detail && <span className="explorer-sender-address" dir="auto" title={groupDetail(group)}>{displayText(groupDetail(group))} · </span>}
                    {t('common.emailCount', { count: entry.emails.length })} · {t('explorer.vaultCount', { count: entry.emails.filter(email => email.isArchived).length })}
                    {entry.emails.some(isUnread) && <> · {t('explorer.unreadCount', { count: entry.emails.filter(isUnread).length })}</>}
                  </span>
                </span>
                <span className="explorer-group-date">{group.lastDate ? formatEmailDate(group.lastDate) : ''}</span>
                <ChevronRight size={14} className="shrink-0 text-mail-text-muted" aria-hidden="true" />
                </>}
              </button>
            </ExplorerRow>;
          })}
        </ExplorerCollection>}
      </div>
    </div>
    <footer className="explorer-footer">
      <span>{t('explorer.vaultCount', { count: vaultCount })}{selectedEmailIds.size > 0 && <> · {t('explorer.selected', { count: selectedEmailIds.size })}</>}</span>
      {partial && <span data-testid="explorer-partial">{t(hasMore ? 'explorer.partial' : 'explorer.partialUnavailable')}</span>}
      {hasMore && onLoadMore && <button type="button" className="mail-toolbar-button" disabled={loadingMore} onClick={onLoadMore}>
        {t(loadingMore ? 'explorer.loading' : 'explorer.loadMore')}</button>}
    </footer>
  </section>;
}
