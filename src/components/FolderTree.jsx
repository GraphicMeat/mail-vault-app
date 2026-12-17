import { FolderCollection } from './ui/primitives.js';
import React, { useMemo, createContext, useContext } from 'react';
import { ChevronDown, ChevronRight, Pin } from 'lucide-react';
import { getMailboxIcon } from '../utils/mailboxIcon.js';
import { buildMailboxTree } from '../services/workflows/mailboxTree';
import { pruneFolderTree } from '../utils/folderModes';
import { mailboxLabel } from '../utils/imapUtf7';
import { useT } from '../i18n/index.js';
import { useSettingsStore } from '../stores/settingsStore';
import { useViewHideStore } from '../stores/viewHideStore';
import { folderIconColor } from '../utils/folderIconColor';

// The glyph table moved to src/utils/mailboxIcon.js (the phone's drawer uses it too); its
// importers here keep working through this re-export.
export { getMailboxIcon };

// Custom icon colours are saved per account; the tree is told which one it draws.
const AccountScope = createContext(null);
// The account's pinned paths (a Set), so a row can draw its pin without every level passing it down.
const PinnedScope = createContext(null);


/** The pin after a pinned folder's name: it says why the folder stays when others fold away. */
function PinGlyph({ path, size = 11 }) {
  const t = useT();
  const pinned = useContext(PinnedScope);
  if (!pinned?.has(path)) return null;
  return <Pin size={size} role="img" aria-label={t('sidebar.pinnedFolder')} data-testid="folder-pin"
    className="shrink-0 text-mail-accent-text" />;
}

/** A folder's icon: its role colour, the theme accent, or the colour picked for it.
 *  Outside a tree (Move to, a view's folders) the caller names the account. */
export function FolderIcon({ node, accountId: forAccount, ...props }) {
  const Icon = getMailboxIcon(node);
  const scoped = useContext(AccountScope);
  const accountId = forAccount ?? scoped;
  const style = useSettingsStore(s => s.folderIconStyle);
  const colors = useSettingsStore(s => s.folderIconColors);
  return <Icon {...props} style={{ color: folderIconColor(node, { style, colors, accountId }) }} />;
}

/**
 * A closed folder's unread badge: STATUS's unseen count, less the unread
 * messages a saved view holds there while "hide view mail" keeps them off the
 * folder's list (the daemon's count, `unreadByMailbox`). Unknown (null) takes
 * nothing off, and a STATUS older than the daemon's answer never goes below 0.
 */
function useUnseenOf(counts) {
  const accountId = useContext(AccountScope);
  const hiding = useSettingsStore(s => !!s.hideViewMail);
  const held = useViewHideStore(s => (hiding && accountId ? s.unreadByMailbox : null));
  return path => Math.max(0, (counts?.[path]?.unseen || 0) - (held?.[`${accountId}|${path}`] || 0));
}

// The vault-only folders (merged in as `local` rows by withLocalFolders):
// MBOX imports kept on this computer, flat, and Outlook / Thunderbird imports
// as separate folders, one root each with the source tree nested under it.
// buildMailboxTree leaves them out of the server tree; they are drawn as a
// tree of their own, in a group of their own.
const localTree = (mailboxes) => buildMailboxTree(mailboxes, { local: true });

/**
 * "On this computer": the local folders after the server's tree. The group
 * carries its name for assistive tech; the compact rail shows a rule instead
 * of the heading text.
 */
function LocalGroup({ nodes, compact, children }) {
  const t = useT();
  if (!nodes.length) return null;
  const label = t('sidebar.onThisComputer');
  return (
    <div role="group" aria-label={label} data-testid="local-folders">
      {compact
        ? <hr className="my-1.5 border-mail-border" aria-hidden="true" />
        : <div className="sidebar-section-heading mt-3" aria-hidden="true">
            <h3 className="text-xs font-semibold text-mail-text-muted">{label}</h3>
          </div>}
      {children}
    </div>
  );
}

const INDENT = 12;

/** The chevron that opens a folder with folders inside — same in both styles. */
function FolderToggle({ node, isOpen, onToggle, size = 14 }) {
  const t = useT();
  return (
    <button
      type="button"
      data-testid="folder-toggle"
      data-path={node.path}
      aria-label={isOpen ? t('sidebar.collapseFolder') : t('sidebar.expandFolder')}
      className="sidebar-folder-toggle p-0.5 shrink-0"
      onClick={(e) => { e.stopPropagation(); onToggle(node.path); }}
    >
      {isOpen ? <ChevronDown size={size} /> : <ChevronRight size={size} />}
    </button>
  );
}

/**
 * Right-click a folder: report the node and where the pointer was, so the
 * caller can open its menu there. Without a handler the browser's own menu
 * still comes up — that is the honest default for a build with no folder ops.
 */
const contextMenuHandler = (node, onContextMenu) => onContextMenu
  ? (e) => { e.preventDefault(); e.stopPropagation(); onContextMenu(node, { x: e.clientX, y: e.clientY }); }
  : undefined;

/** Click a folder: select it, or open it when the server says it holds nothing. */
function activate(node, onToggle, onSelect) {
  if (node.noselect) { if (node.children.length) onToggle(node.path); }
  else onSelect(node.path);
}

function FolderRow({ node, activeMailbox, expanded, onToggle, onSelect, compact, counts, onContextMenu, flash, onFlashEnd }) {
  const hasChildren = node.children.length > 0;
  const isOpen = expanded.has(node.path);
  const isActive = !node.noselect && activeMailbox === node.path;
  const label = mailboxLabel(node.name);
  // The open folder's own list is the live count; STATUS is for the rest.
  const unseen = useUnseenOf(counts)(node.path);
  const showCount = unseen > 0 && !isActive;

  return (
    <>
      <div
        role="button" tabIndex={node.noselect && !hasChildren ? undefined : 0}
        onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); activate(node, onToggle, onSelect); } }}
        data-testid="folder-row"
        data-path={node.path}
        data-depth={node.depth}
        aria-current={isActive ? 'true' : undefined}
        title={label}
        style={{ paddingLeft: compact ? (hasChildren ? 2 : 28) : 8 + node.depth * INDENT }}
        className={`sidebar-folder-row relative flex items-center gap-2 pr-2 py-1.5 mb-1 rounded-lg transition-colors
                   ${node.noselect && !hasChildren ? 'cursor-default' : 'cursor-pointer'}
                   ${isActive
                     ? 'bg-mail-accent/10 text-mail-accent-text'
                     : 'text-mail-text hover:bg-mail-surface-hover'}`}
        onClick={() => activate(node, onToggle, onSelect)}
        onContextMenu={contextMenuHandler(node, onContextMenu)}
      >
        {hasChildren ? (
          <FolderToggle node={node} isOpen={isOpen} onToggle={onToggle} />
        ) : (
          !compact && <div className="w-5 shrink-0" />
        )}
        {compact ? <span className="relative inline-flex shrink-0" data-testid="folder-rail-icon">
          <FolderIcon node={node} size={14} className="shrink-0" />
          {showCount && <span data-testid="folder-unseen" className="sidebar-rail-count">{unseen > 99 ? '99+' : unseen}</span>}
        </span> : <FolderIcon node={node} size={16} className="shrink-0" />}
        {!compact && <span className="text-sm flex-1 truncate">{label}</span>}
        {!compact && <PinGlyph path={node.path} />}
        {isActive && flash?.path === node.path && (
          <span key={flash.n} data-testid="folder-flash" className="folder-flash" aria-hidden="true" onAnimationEnd={onFlashEnd} />
        )}
        {showCount && !compact && (
          <span data-testid="folder-unseen" className="ml-auto text-xs tabular-nums text-mail-text-muted">
            {unseen > 99 ? '99+' : unseen}
          </span>
        )}
      </div>

      {hasChildren && isOpen && node.children.map(child => (
        <FolderRow
          key={child.path}
          node={child}
          activeMailbox={activeMailbox}
          expanded={expanded}
          onToggle={onToggle}
          onSelect={onSelect}
          compact={compact}
          counts={counts}
          onContextMenu={onContextMenu}
          flash={flash}
          onFlashEnd={onFlashEnd}
        />
      ))}
    </>
  );
}

// Search keeps the original nodes and server paths. Its temporary result list
// never changes which branches the user has expanded in the normal tree.
const searchText = value => String(value).normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase();

function FolderSearchResults({ tree, query, activeMailbox, onSelect, counts, onContextMenu }) {
  const t = useT();
  const unseenOf = useUnseenOf(counts);
  const matches = useMemo(() => {
    const words = searchText(query.trim()).split(/\s+/);
    const results = [];
    const visit = (nodes, trail = []) => {
      for (const node of nodes) {
        const label = mailboxLabel(node.name);
        const fullPath = [...trail, label].join(' › ');
        const searchable = searchText(`${fullPath} ${mailboxLabel(node.path)}`);
        if (!node.noselect && words.every(word => searchable.includes(word))) {
          results.push({ node, label, trail: trail.join(' › '), fullPath });
        }
        visit(node.children, [...trail, label]);
      }
    };
    visit(tree);
    return results;
  }, [tree, query]);

  if (!matches.length) return <p role="status" className="px-2 py-3 text-xs text-mail-text-muted">{t('sidebar.noFoldersFound')}</p>;
  if (FolderCollection) return <ReviewFolders tree={matches.map(m => m.node)} local={[]} expanded={new Set()}
    results={new Map(matches.map(m => [m.node.path, m.fullPath]))} {...{activeMailbox, onSelect, counts, onContextMenu}} />;

  return matches.map(({ node, label, trail, fullPath }) => {
    const active = activeMailbox === node.path;
    const unseen = unseenOf(node.path);
    return <button type="button" key={node.path} data-testid="folder-row" data-path={node.path}
      aria-label={fullPath} aria-current={active ? 'true' : undefined} title={fullPath}
      onClick={() => onSelect(node.path)}
      onContextMenu={contextMenuHandler(node, onContextMenu)}
      className={`sidebar-folder-search-result w-full min-w-0 flex items-center gap-2 px-2 py-2 mb-1 rounded-lg text-left ${active
        ? 'bg-mail-accent-tint text-mail-accent-text'
        : 'text-mail-text hover:bg-mail-surface-hover'}`}>
      <FolderIcon node={node} size={16} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{label}</span>
        {trail && <span className={`block truncate text-[11px] ${active ? 'text-mail-accent-text' : 'text-mail-text-muted'}`}>{trail}</span>}
      </span>
      {unseen > 0 && !active && <span data-testid="folder-unseen" className="shrink-0 text-xs tabular-nums text-mail-text-muted">{unseen > 99 ? '99+' : unseen}</span>}
    </button>;
  });
}

/**
 * The account's folders, drawn the way the server files them.
 *
 * Takes the FLAT mailbox list the store holds and derives the hierarchy here —
 * see mailboxTree.js for why the stored list must stay flat.
 */
export function FolderTree({ accountId = null, pinned = null, ...props }) {
  return <AccountScope.Provider value={accountId}><PinnedScope.Provider value={pinned}>
    <FolderTreeBody {...props} />
  </PinnedScope.Provider></AccountScope.Provider>;
}

/**
 * `visiblePaths` (a Set) draws only those folders and the parents the tree files them under
 * (utils/folderModes.js pruneFolderTree), `reveal` opens the parents that hold a pinned or open one;
 * search still looks through every folder, so no mode makes one unreachable.
 */
function useShownTree(mailboxes, visiblePaths, reveal, expanded) {
  const all = useMemo(() => buildMailboxTree(mailboxes), [mailboxes]);
  const allLocal = useMemo(() => localTree(mailboxes), [mailboxes]);
  const tree = useMemo(() => (visiblePaths ? pruneFolderTree(all, visiblePaths) : all), [all, visiblePaths]);
  const local = useMemo(() => (visiblePaths ? pruneFolderTree(allLocal, visiblePaths) : allLocal), [allLocal, visiblePaths]);
  const open = useMemo(() => (reveal?.size ? new Set([...expanded, ...reveal]) : expanded), [expanded, reveal]);
  return { all, allLocal, tree, local, open };
}

function ReviewFolders({ tree, local, counts, expanded, activeMailbox, onToggle, onSelect, onContextMenu, compact, bubbles, flash, onFlashEnd, results }) {
  const t = useT();
  const unseenOf = useUnseenOf(counts);
  const props = { expanded, activeMailbox, onToggle, onSelect, compact, bubbles, flash, onFlashEnd, results, unseenOf,
    Icon: FolderIcon, Pin: PinGlyph, contextMenu: node => contextMenuHandler(node, onContextMenu) };
  return <>
    <FolderCollection {...props} nodes={tree} label={t('sidebar.folders')} />
    <LocalGroup nodes={local} compact={compact}>
      <FolderCollection {...props} nodes={local} label={t('sidebar.onThisComputer')} />
    </LocalGroup>
  </>;
}

function FolderTreeBody({
  mailboxes, activeMailbox, expanded: storedExpanded, onToggle, onSelect, compact = false, counts, onContextMenu, searchQuery = '',
  flash, onFlashEnd, visiblePaths = null, reveal = null,
}) {
  const { all, allLocal, tree, local, open: expanded } = useShownTree(mailboxes, visiblePaths, reveal, storedExpanded);

  if (searchQuery.trim()) return <FolderSearchResults tree={[...all, ...allLocal]} query={searchQuery}
    activeMailbox={activeMailbox} onSelect={onSelect} counts={counts} onContextMenu={onContextMenu} />;

  if (FolderCollection) return <ReviewFolders {...{tree, local, counts, expanded, activeMailbox, onToggle, onSelect, onContextMenu, compact, flash, onFlashEnd}} />;

  const row = node => (
    <FolderRow
      key={node.path}
      node={node}
      activeMailbox={activeMailbox}
      expanded={expanded}
      onToggle={onToggle}
      onSelect={onSelect}
      compact={compact}
      counts={counts}
      onContextMenu={onContextMenu}
      flash={flash}
      onFlashEnd={onFlashEnd}
    />
  );
  return <>
    {tree.map(row)}
    <LocalGroup nodes={local} compact={compact}>{local.map(row)}</LocalGroup>
  </>;
}

function FolderChip({ node, trail, activeMailbox, expanded, onToggle, onSelect, counts, onContextMenu }) {
  const hasChildren = node.children.length > 0;
  const isActive = !node.noselect && activeMailbox === node.path;
  const label = mailboxLabel(node.name);
  // Same rule as the row: the open folder's own list is the live count.
  const unseen = useUnseenOf(counts)(node.path);
  const showCount = unseen > 0 && !isActive;

  return (
    <div
      role="button" tabIndex={node.noselect && !hasChildren ? undefined : 0}
      onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); activate(node, onToggle, onSelect); } }}
      data-testid="folder-row"
      data-path={node.path}
      data-depth={node.depth}
      aria-current={isActive ? 'true' : undefined}
      title={[...trail, label].join(' › ')}
      className={`sidebar-folder-chip max-w-full min-w-0 inline-flex items-center gap-1.5 pl-2.5 py-1.5 rounded-full text-xs transition-colors border
                 ${hasChildren ? 'pr-1' : 'pr-2.5'}
                 ${node.noselect && !hasChildren ? 'cursor-default' : 'cursor-pointer'}
                 ${isActive
                   ? 'bg-mail-accent-tint text-mail-accent-text border-mail-accent'
                   : 'text-mail-text border-mail-border hover:bg-mail-surface-hover'}`}
      onClick={() => activate(node, onToggle, onSelect)}
      onContextMenu={contextMenuHandler(node, onContextMenu)}
    >
      <FolderIcon node={node} size={12} className="shrink-0" />
      <span className="truncate max-w-[180px]">{label}</span>
      <PinGlyph path={node.path} size={10} />
      {showCount && (
        <span data-testid="folder-unseen" className="ml-1 text-[11px] tabular-nums opacity-80">
          {unseen > 99 ? '99+' : unseen}
        </span>
      )}
      {hasChildren && (
        <FolderToggle node={node} isOpen={expanded.has(node.path)} onToggle={onToggle} size={12} />
      )}
    </div>
  );
}

function BubbleLevel({ nodes, trail, ...rest }) {
  // A wrapped row per run of siblings. An open parent ends its run so its
  // children can hang beneath it; the siblings after it start a fresh row,
  // which is what keeps two open parents from pooling their children.
  const runs = [];
  let chips = [];
  for (const n of nodes) {
    chips.push(n);
    if (n.children.length && rest.expanded.has(n.path)) { runs.push({ chips, open: n }); chips = []; }
  }
  if (chips.length) runs.push({ chips, open: null });

  return runs.map(({ chips, open }, i) => (
    <React.Fragment key={open ? open.path : `run-${i}`}>
      <div className="sidebar-folder-bubbles flex flex-wrap gap-1.5">
        {chips.map(n => <FolderChip key={n.path} node={n} trail={trail} {...rest} />)}
      </div>
      {open && (
        <div className="sidebar-folder-bubbles ml-2 pl-2 border-l border-mail-border flex flex-col gap-1.5">
          <BubbleLevel nodes={open.children} trail={[...trail, mailboxLabel(open.name)]} {...rest} />
        </div>
      )}
    </React.Fragment>
  ));
}

/**
 * The same tree as chips: the tag-cloud sidebar style.
 *
 * A chip carries only its own name — the breadcrumb chips this replaced
 * ("Telefonie › NFon AG") read as unrelated folders — and a parent gets the
 * tree's chevron, with its children indented beneath it while open.
 */
export function FolderBubbles({ accountId = null, pinned = null, ...props }) {
  return <AccountScope.Provider value={accountId}><PinnedScope.Provider value={pinned}>
    <FolderBubblesBody {...props} />
  </PinnedScope.Provider></AccountScope.Provider>;
}

function FolderBubblesBody({
  mailboxes, activeMailbox, expanded: storedExpanded, onToggle, onSelect, counts, onContextMenu, searchQuery = '',
  visiblePaths = null, reveal = null,
}) {
  const { all, allLocal, tree, local, open: expanded } = useShownTree(mailboxes, visiblePaths, reveal, storedExpanded);

  if (searchQuery.trim()) return <FolderSearchResults tree={[...all, ...allLocal]} query={searchQuery}
    activeMailbox={activeMailbox} onSelect={onSelect} counts={counts} onContextMenu={onContextMenu} />;

  if (FolderCollection) return <ReviewFolders bubbles {...{tree, local, counts, expanded, activeMailbox, onToggle, onSelect, onContextMenu}} />;
  const rest = { activeMailbox, expanded, onToggle, onSelect, counts, onContextMenu };
  return (
    <div className="sidebar-folder-bubbles flex flex-col gap-1.5">
      <BubbleLevel nodes={tree} trail={[]} {...rest} />
      <LocalGroup nodes={local}>
        <div className="sidebar-folder-bubbles flex flex-col gap-1.5">
          <BubbleLevel nodes={local} trail={[]} {...rest} />
        </div>
      </LocalGroup>
    </div>
  );
}
