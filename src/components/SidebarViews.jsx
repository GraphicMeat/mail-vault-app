import React from 'react';
import { Plus, Pencil, StickyNote, Users } from 'lucide-react';
import { FolderIcon } from './FolderTree';
import { useViewStore, viewLabel, viewFolderLabel } from '../stores/viewStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useT } from '../i18n/index.js';
import { formatCount } from '../utils/formatCount';
import { ViewIcon } from './ViewIcon';
import { FoldChevron } from './sidebar/AccountRows';
import { SectionFold } from './sidebar/SectionFold';
import { sidebarSelection } from '../utils/sidebarSelection';

/// A view's or a view folder's badge, per `viewCountMode`: unread in the
/// accounts' own badge (none at zero), the total in muted digits, or
/// `unread/total` in the badge (the total alone when nothing is unread).
/// The unread badge says in its tooltip that it is unread, and of how many: the list shows them all.
function ViewCount({ mode = 'unread', total, unread, testId }) {
  const t = useT();
  const cap = n => n > 99 ? '99+' : n;
  if (mode === 'total' || (mode === 'both' && !unread)) {
    return total ? <span className="sidebar-view-count" data-testid={testId}>{total}</span> : null;
  }
  if (!unread) return null;
  const says = t('views.unreadOfTotal', { unread: formatCount(unread), total: formatCount(Math.max(total || 0, unread)) });
  return <span className="sidebar-unread-count" data-testid={testId} title={says}>{mode === 'both' ? `${cap(unread)}/${cap(total)}` : cap(unread)}</span>;
}

/// Saved views, pinned above the accounts: a view carries its account scope as
/// a property, so it belongs to no one account's folder tree.
///
/// Nothing here edits a view, and no row carries a way to: views are edited on
/// the Views page in Settings, where the builder can show what a change would
/// find before it is saved. A row only opens its view.
///
/// Notes to Self and Contacts sit above them as fixed entries: neither is a saved view, and
/// neither can be edited, folded away or deleted.
///
/// While a full page (Notes to Self, Contacts, Insights) hides the mail view, no view is
/// marked: the page is the one selection on screen. A view click leaves that
/// page through `onOpenMail`, the exit every other mail entry takes.
/// A folder under a view: its role's own name and icon on every account, else
/// the folder's path.
/// The icon is the sidebar tree's: same glyph, same colour look, and the colour
/// picked for the folder when the view finds it in one account only.
const FOLDER_SPECIAL_USE = {
  inbox: '\\Inbox', sent: '\\Sent', drafts: '\\Drafts', archive: '\\Archive', junk: '\\Junk', trash: '\\Trash',
};
export const folderNode = (folder) => {
  const [only, ...more] = Object.entries(folder.targets || {});
  const [accountId, path] = only && !more.length ? only : [undefined, folder.name];
  return { accountId, node: { path, specialUse: FOLDER_SPECIAL_USE[folder.role] ?? null } };
};

/// `hidden`: the rows Customize Sidebar put away (`{ views, notes, contacts }`, settingsStore
/// `sidebarHidden`). With Views hidden, Notes to Self and Contacts stay, without the section.
export function SidebarViews({ collapsed = false, onOpenSettings, onOpenNotes, onOpenContacts, onOpenMail, notesOpen = false, contactsOpen = false, mailHidden = notesOpen || contactsOpen, hidden = null }) {
  const t = useT();
  const views = useViewStore(state => state.views);
  const counts = useViewStore(state => state.counts);
  const unreadCounts = useViewStore(state => state.unreadCounts);
  const activeViewId = useViewStore(state => state.activeViewId);
  // The view marked, by the rule the whole sidebar and the phone's drawer share.
  const markedView = sidebarSelection({ viewId: activeViewId, mailHidden }).view;
  const unavailableReason = useViewStore(state => state.unavailableReason);
  const openView = useViewStore(state => state.openView);
  const closeView = useViewStore(state => state.closeView);
  const viewFolders = useViewStore(state => state.viewFolders);
  const activeFolderKey = useViewStore(state => state.activeFolderKey);
  const openViewFolder = useViewStore(state => state.openViewFolder);
  const folded = useSettingsStore(state => state.viewsSectionCollapsed);
  const toggleFold = useSettingsStore(state => state.toggleViewsSection);
  const countMode = useSettingsStore(state => state.viewCountMode);
  /// 'fold': the Inbox and a chevron for the rest; 'inbox': the Inbox alone; 'all': every folder.
  const folderMode = useSettingsStore(state => state.viewFolderMode) || 'fold';
  const foldersOpen = useSettingsStore(state => state.viewFoldersOpen);
  const toggleFoldersOpen = useSettingsStore(state => state.toggleViewFoldersOpen);

  const openSettingsPage = () => onOpenSettings?.('views');
  /// The + makes a view, the way the accounts + adds an account. Settings is
  /// its own window and cannot be handed a prop from here, so the intent goes
  /// through the store and the Views page picks it up as it opens.
  const newView = () => { useViewStore.setState({ pendingNew: true }); openSettingsPage(); };

  /// The open view's folders, right below its row. Only the wide sidebar
  /// shows them, and never a folder the view finds nothing in.
  const found = (viewFolders || []).filter(folder => folder.count > 0);
  const foldable = folderMode === 'fold' && found.length > 0;
  const unfolded = view => folderMode === 'all' || (folderMode === 'fold' && !!foldersOpen?.[view.id]);
  // Folded, no folder shows: the view's row is the selection, and the list
  // title names the folder on screen. Not waiting on the folders, or nothing
  // would be marked while they are asked for.
  const isFolded = view => folderMode === 'fold' && !unfolded(view);
  const folderList = (view) => {
    if (isFolded(view)) return null;
    // Inbox only: the Inbox, and the folder on screen.
    const shown = unfolded(view) ? found : found.filter(folder => folder.role === 'inbox' || folder.key === activeFolderKey);
    if (!shown.length) return null;
    return <div className="sidebar-view-folders" role="group" aria-label={viewLabel(view, t)} data-testid={`view-folders-${view.id}`}>
      {shown.map(folder => {
        const { node, accountId } = folderNode(folder);
        const name = viewFolderLabel(folder, t);
        const active = activeFolderKey === folder.key;
        return <button key={folder.key} type="button" data-testid={`view-folder-${folder.key}`}
          className={`sidebar-view-row sidebar-view-folder-row${active ? ' is-active' : ''}`}
          aria-current={active ? 'true' : undefined} title={name}
          onClick={() => { onOpenMail?.(); return openViewFolder?.(folder.key); }}>
          <FolderIcon node={node} accountId={accountId} size={14} aria-hidden="true" />
          <span className="sidebar-view-name">{name}</span>
          <ViewCount mode={countMode} total={folder.count} unread={folder.unread} />
        </button>;
      })}
    </div>;
  };

  const row = (view) => {
    const label = viewLabel(view, t);
    const count = counts?.[view.id];
    const open = markedView === view.id;
    // A folder of the view is the selection then, not the view itself; the
    // rail and a folded view show no folders, so there the view stays marked.
    const whole = open && (collapsed || !activeFolderKey);
    const active = whole || (open && isFolded(view));
    const button = <button key={view.id} type="button" data-testid={`view-row-${view.id}`}
      className={`sidebar-view-row${active ? ' is-active' : ''}`}
      aria-current={active ? 'true' : undefined}
      title={label}
      // Searches open across folders. Other views open at Inbox, or whole when they hold
      // unread mail outside it. From a folder it goes back to the whole view; from the whole view it closes it.
      onClick={() => { onOpenMail?.(); return whole ? closeView() : open ? openView(view, { folder: null }) : openView(view, { inbox: !view.def?.search }); }}>
      <ViewIcon icon={view.icon} size={collapsed ? 18 : 14} />
      {!collapsed && <>
        <span className="sidebar-view-name">{label}</span>
        <ViewCount mode={countMode} total={count} unread={unreadCounts?.[view.id]} testId={`view-count-${view.id}`} />
      </>}
    </button>;
    if (collapsed || !open) return button;
    if (!foldable) return <React.Fragment key={view.id}>{button}{folderList(view)}</React.Fragment>;
    // One row, as a group's is: the line carries the mark and the hover, the chevron sits inside it
    // (a button cannot hold a button) with its own hover, a step darker than the row's.
    return <React.Fragment key={view.id}>
      <div className={`sidebar-view-line${active ? ' is-active' : ''}`}>
        {button}
        <FoldChevron name={label} folded={!unfolded(view)} side="right" testId={`view-folders-fold-${view.id}`}
          onToggle={() => toggleFoldersOpen?.(view.id)} />
      </div>
      {folderList(view)}
    </React.Fragment>;
  };

  const notesEntry = <button type="button" data-testid="open-notes"
    className={`sidebar-view-row${notesOpen ? ' is-active' : ''}`}
    aria-current={notesOpen ? 'page' : undefined}
    aria-label={collapsed ? t('notes.title') : undefined}
    title={t('notes.title')} onClick={() => onOpenNotes?.()}>
    <StickyNote size={collapsed ? 18 : 14} aria-hidden="true" />
    {!collapsed && <span className="sidebar-view-name">{t('notes.title')}</span>}
  </button>;

  const contactsEntry = <button type="button" data-testid="open-contacts"
    className={`sidebar-view-row${contactsOpen ? ' is-active' : ''}`}
    aria-current={contactsOpen ? 'page' : undefined}
    aria-label={collapsed ? t('contacts.title') : undefined}
    title={t('contacts.title')} onClick={() => onOpenContacts?.()}>
    <Users size={collapsed ? 18 : 14} aria-hidden="true" />
    {!collapsed && <span className="sidebar-view-name">{t('contacts.title')}</span>}
  </button>;

  const showNotes = !hidden?.notes;
  const showContacts = !hidden?.contacts;
  const showViews = !hidden?.views;
  if (!showNotes && !showContacts && !showViews) return null;

  if (collapsed) {
    return <div className="sidebar-collapsed-views w-full py-2 border-b border-mail-border flex flex-col items-center gap-1"
      aria-label={t('views.section')}>
      {showNotes && notesEntry}
      {showContacts && contactsEntry}
      {showViews && views?.map(row)}
    </div>;
  }

  return <>
    {(showNotes || showContacts) && <div className="sidebar-notes-entry flex flex-col pb-0.5">{showNotes && notesEntry}{showContacts && contactsEntry}</div>}
    {showViews && <section className="sidebar-views-section" aria-label={t('views.section')}>
      <div className="sidebar-section-heading">
        {/* The heading itself folds the section: a separate chevron beside a
            heading that does nothing is two targets for one act. */}
        <SectionFold className="sidebar-views-fold" data-testid="views-fold" label={t('views.section')}
          folded={folded} onToggle={toggleFold} />
        <button type="button" className="sidebar-view-edit" data-testid="view-edit"
          aria-label={t('views.edit')} title={t('views.edit')} onClick={openSettingsPage}>
          <Pencil size={14} />
        </button>
        <button type="button" className="sidebar-view-new" data-testid="view-new"
          aria-label={t('views.new')} title={t('views.new')} onClick={newView}>
          <Plus size={14} />
        </button>
      </div>
      {!folded && <>
        <div className="sidebar-view-list">
          {views.map(row)}
        </div>
        {markedView && unavailableReason && <p className="sidebar-views-unavailable" role="status" data-testid="views-unavailable">
          {t(`views.unavailable.${unavailableReason}`)}
        </p>}
      </>}
    </section>}
  </>;
}
