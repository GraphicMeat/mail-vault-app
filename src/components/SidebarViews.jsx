import React from 'react';
import { Plus, Pencil, ChevronRight, ChevronDown, StickyNote, Users } from 'lucide-react';
import { FolderIcon } from './FolderTree';
import { useViewStore, viewLabel } from '../stores/viewStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useT } from '../i18n/index.js';
import { ViewIcon } from './ViewIcon';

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
const FOLDER_ROLES = {
  inbox: { label: 'sidebar.inbox', specialUse: '\\Inbox' },
  sent: { label: 'list.sent', specialUse: '\\Sent' },
  drafts: { label: 'sidebar.drafts', specialUse: '\\Drafts' },
  archive: { label: 'common.archive', specialUse: '\\Archive' },
  junk: { label: 'mobile.folder.junk', specialUse: '\\Junk' },
  trash: { label: 'settings.storage.trash', specialUse: '\\Trash' },
};
const folderNode = (folder) => {
  const [only, ...more] = Object.entries(folder.targets || {});
  const [accountId, path] = only && !more.length ? only : [undefined, folder.name];
  return { accountId, node: { path, specialUse: FOLDER_ROLES[folder.role]?.specialUse ?? null } };
};

/// `hidden`: the rows Customize Sidebar put away (`{ views, notes, contacts }`, settingsStore
/// `sidebarHidden`). With Views hidden, Notes to Self and Contacts stay, without the section.
export function SidebarViews({ collapsed = false, onOpenSettings, onOpenNotes, onOpenContacts, onOpenMail, notesOpen = false, contactsOpen = false, mailHidden = notesOpen || contactsOpen, hidden = null }) {
  const t = useT();
  const views = useViewStore(state => state.views);
  const counts = useViewStore(state => state.counts);
  const activeViewId = useViewStore(state => state.activeViewId);
  const unavailableReason = useViewStore(state => state.unavailableReason);
  const openView = useViewStore(state => state.openView);
  const closeView = useViewStore(state => state.closeView);
  const viewFolders = useViewStore(state => state.viewFolders);
  const activeFolderKey = useViewStore(state => state.activeFolderKey);
  const openViewFolder = useViewStore(state => state.openViewFolder);
  const folded = useSettingsStore(state => state.viewsSectionCollapsed);
  const toggleFold = useSettingsStore(state => state.toggleViewsSection);

  const openSettingsPage = () => onOpenSettings?.('views');
  /// The + makes a view, the way the accounts + adds an account. Settings is
  /// its own window and cannot be handed a prop from here, so the intent goes
  /// through the store and the Views page picks it up as it opens.
  const newView = () => { useViewStore.setState({ pendingNew: true }); openSettingsPage(); };

  /// The open view's folders, right below its row. Only the wide sidebar
  /// shows them, and never a folder the view finds nothing in.
  const folderList = (view) => {
    const shown = (viewFolders || []).filter(folder => folder.count > 0);
    if (!shown.length) return null;
    return <div className="sidebar-view-folders" role="group" aria-label={viewLabel(view, t)} data-testid={`view-folders-${view.id}`}>
      {shown.map(folder => {
        const role = FOLDER_ROLES[folder.role];
        const { node, accountId } = folderNode(folder);
        const name = role ? t(role.label) : folder.name;
        const active = activeFolderKey === folder.key;
        return <button key={folder.key} type="button" data-testid={`view-folder-${folder.key}`}
          className={`sidebar-view-row sidebar-view-folder-row${active ? ' is-active' : ''}`}
          aria-current={active ? 'true' : undefined} title={name}
          onClick={() => { onOpenMail?.(); return openViewFolder?.(folder.key); }}>
          <FolderIcon node={node} accountId={accountId} size={14} aria-hidden="true" />
          <span className="sidebar-view-name">{name}</span>
          <span className="sidebar-view-count">{folder.count}</span>
        </button>;
      })}
    </div>;
  };

  const row = (view) => {
    const label = viewLabel(view, t);
    const count = counts?.[view.id];
    const open = activeViewId === view.id && !mailHidden;
    // A folder of the view is the selection then, not the view itself; the
    // rail shows no folders, so there the view stays marked.
    const active = open && (collapsed || !activeFolderKey);
    const button = <button key={view.id} type="button" data-testid={`view-row-${view.id}`}
      className={`sidebar-view-row${active ? ' is-active' : ''}`}
      aria-current={active ? 'true' : undefined}
      title={label}
      // From a folder the title goes back to the whole view; from the whole
      // view it closes it.
      onClick={() => { onOpenMail?.(); return active ? closeView() : open ? openView(view, { folder: null }) : openView(view); }}>
      <ViewIcon icon={view.icon} size={collapsed ? 18 : 14} />
      {!collapsed && <>
        <span className="sidebar-view-name">{label}</span>
        {count ? <span className="sidebar-view-count" data-testid={`view-count-${view.id}`}>{count}</span> : null}
      </>}
    </button>;
    if (collapsed || !open) return button;
    return <React.Fragment key={view.id}>{button}{folderList(view)}</React.Fragment>;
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

  if (!showViews) return <div className="sidebar-notes-entry flex flex-col pb-0.5">{showNotes && notesEntry}{showContacts && contactsEntry}</div>;

  return <section className="sidebar-views-section" aria-label={t('views.section')}>
    <div className="sidebar-section-heading">
      {/* The heading itself folds the section: a separate chevron beside a
          heading that does nothing is two targets for one act. */}
      <button type="button" className="sidebar-views-fold" data-testid="views-fold"
        aria-expanded={!folded} onClick={toggleFold}>
        {folded ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        <h2>{t('views.section')}</h2>
      </button>
      <button type="button" className="sidebar-view-edit" data-testid="view-edit"
        aria-label={t('views.edit')} title={t('views.edit')} onClick={openSettingsPage}>
        <Pencil size={14} />
      </button>
      <button type="button" className="sidebar-view-new" data-testid="view-new"
        aria-label={t('views.new')} title={t('views.new')} onClick={newView}>
        <Plus size={14} />
      </button>
    </div>
    {/* Not in .sidebar-view-list: every button there is a saved view. */}
    {(showNotes || showContacts) && <div className="sidebar-notes-entry flex flex-col pb-0.5">{showNotes && notesEntry}{showContacts && contactsEntry}</div>}
    {!folded && <>
      <div className="sidebar-view-list">
        {views.map(row)}
      </div>
      {activeViewId && !mailHidden && unavailableReason && <p className="sidebar-views-unavailable" role="status" data-testid="views-unavailable">
        {t(`views.unavailable.${unavailableReason}`)}
      </p>}
    </>}
  </section>;
}
