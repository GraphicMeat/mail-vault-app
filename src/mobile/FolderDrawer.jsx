// The folder drawer. Its head is the account in front, drawn as the list header's account button
// (avatar, name or address, chevron; All Inboxes' glyph and name while All Inboxes is open), and
// opens the account switcher (`onSwitchAccount`); an account with an issue wears the warning dot.
// Then the active account's folders, depth first as the engine lists them, with unread counts
// (All Inboxes is picked in the accounts sheet, above the accounts). Special-use folders get their
// translated name; a folder that cannot be opened (`noselect`) is shown as a heading for its
// children. Names come from `folders.js`, glyphs and their colours from drawer/ (desktop's mailbox
// icon in desktop's folder colour, over the phone's `folderIconStyle` and `folderIconColors`);
// holding a folder offers Pin / Unpin, desktop's folder actions (New subfolder, Rename, Move folder,
// Delete: drawer/FolderOpSheet.jsx) and the colour palette (drawer/FolderColorSheet.jsx). A chevron
// beside the account folds its folders to the pinned ones and the open one; a closed All Inboxes
// section does the same (drawer/folderState.js keeps both on the device).
// While All Inboxes is open (`activeFolder` is ALL_INBOXES) the drawer lists All Inboxes, then one
// collapsible section per shown account (`accounts`, drawer/AccountSection.jsx): avatar, address,
// unread count and the account's own folder tree, read when the section opens, the open ones
// remembered. A tap on one of those folders opens that account's folder (`onSelectIn`). (Desktop's
// UnifiedFolderList reads desktop's account store, so it is not reused.) There is one Drafts: when
// the account has a Drafts folder (`draftsFolder`, folders.js) that folder's row counts the phone's
// local drafts (the folder lists them on top, App.jsx) and carries `data-mv-drafts`; otherwise, and
// in All Inboxes, a Drafts row below the folders (the local drafts, with their count) opens the
// drafts list. Follow up
// (shown while there are follow-up reminders, with the count that found no reply) opens the
// reminders list; in All Inboxes both are every shown account's. The footer's Settings opens the
// settings screen.
// Desktop's shortcuts, as on desktop's sidebar: Insights, the saved views (`views`, with their
// counts, under desktop's Views heading and each with desktop's icon; a tap opens the view's mail,
// ViewResults.jsx; the heading carries desktop's Edit and New, `onEditViews`, `onNewView`), Notes to
// Self and Contacts. They sit above the folders, or below them (`sidebarShortcutsAt`), each hidden
// by desktop's `sidebarHidden` map. The footer is Settings, then desktop's bottom bar (Focus and the
// privacy switch, `sidebarFooter`), then Customize Sidebar (drawer/DrawerCustomize.jsx).
// The drawer covers the screen: its head ends with a close button, in reach of the right thumb.
// Drafts, Follow up and Settings wear the glyphs desktop's sidebar gives them.
import React, { useCallback, useState } from 'react';
import { PrivacyToggle } from './privacy.jsx';
import DrawerCustomize from './drawer/DrawerCustomize.jsx';
import { visibleFolderPaths } from '../utils/folderModes.js';
import { BarChart3, SlidersHorizontal, StickyNote, Timer, Users } from 'lucide-react';
import { Bell, ChevronDown, ChevronRight, EyeOff, File, Pencil, Plus, Settings, X } from 'lucide-react';
import Sheet from './Sheet.jsx';
import { useT } from './i18n.js';
import { useMobileStore } from './store.js';
import { viewBadge } from './prefs.js';
import { draftsFolder, ALL_INBOXES } from './folders.js';
import { Avatar, hasIssue } from './AccountSwitcher.jsx';
import { AllInboxesIcon, ChevronDownIcon } from './icons.jsx';
import { foldedFolderPaths } from '../utils/folderModes.js';
import { ViewIcon } from '../components/ViewIcon.jsx';
import { viewLabel } from '../utils/viewLabel.js';
import { Button } from '../components/ui/Button.jsx';
import AccountSection from './drawer/AccountSection.jsx';
import { GroupedAccounts } from './drawer/AccountGroups.jsx';
import FolderColorSheet from './drawer/FolderColorSheet.jsx';
import FolderOpSheet from './drawer/FolderOpSheet.jsx';
import FolderList from './drawer/FolderList.jsx';
import { readExpanded, writeExpanded } from './drawer/expanded.js';
import { readFolded, writeFolded, readPinned, writePinned, toggledFolded, toggledPin } from './drawer/folderState.js';

function DrawerHead({ account, allInboxes, group = null, onSwitchAccount }) {
  const t = useT();
  if (!account && !allInboxes) return null;
  const name = account?.displayName && account.displayName !== account.email ? account.displayName : account?.email;
  // A group's inbox is named for the group, as desktop's account selector does.
  const allName = group || t('sidebar.allInboxes');
  return (
    <Button
      variant="ghost"
      size="touch"
      className="mv-drawer__account justify-start"
      aria-label={t('mobile.switcher.open', { email: allInboxes ? allName : account.email })}
      onClick={onSwitchAccount}
    >
      {allInboxes ? (
        <span className="mv-avatar mv-avatar--small mv-avatar--all" aria-hidden="true"><AllInboxesIcon size={14} /></span>
      ) : (
        <Avatar account={account} small issue={hasIssue(account)} />
      )}
      <span className="mv-header__email" dir="auto">{allInboxes ? allName : name}</span>
      <ChevronDownIcon className="mv-header__chevron" />
    </Button>
  );
}

/** A view's badge (prefs.js `viewBadge`): an unread count as a folder's, a total muted. */
function ViewCount({ badge }) {
  if (!badge) return null;
  return <span className={`mv-folder__count${badge.unread ? '' : ' mv-folder__count--total'}`}>{badge.text}</span>;
}

export default function FolderDrawer({ account, accounts = [], unread = {}, inboxGroup = null, onOpenGroup = null, onAllInboxes = null, folders, activeFolder, onSelect, onSelectIn, onClose, onSwitchAccount, drafts = 0, onDrafts, followUps = 0, followUpsDue = 0, onFollowUps, onSettings, views = [], viewCounts = {}, viewUnread = {}, onView, activeView = null, onEditViews, onNewView, onHideViews, hidingViews = false, onFocus = null, onNotes = null, onInsights = null, onContacts = null, still = false }) {
  const t = useT();
  const countMode = useMobileStore((s) => s.prefs.viewCountMode);
  const density = useMobileStore((s) => s.prefs.sidebarDensity) === 'compact' ? 'compact' : 'comfortable';
  const allInboxes = activeFolder === ALL_INBOXES;
  // An open saved view is the drawer's selection (as desktop's sidebar marks it): no folder beside it.
  const markedFolder = activeView ? null : activeFolder;
  // The account's Drafts folder is the one Drafts: the local drafts are counted on it.
  const draftsPath = allInboxes ? null : draftsFolder(folders)?.path ?? null;
  // The account sections that are open (kept between launches), and the folder being coloured.
  const [open, setOpen] = useState(readExpanded);
  const [coloring, setColoring] = useState(null); // { folder, accountId }
  const toggle = useCallback((id) => {
    setOpen((ids) => {
      const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
      writeExpanded(next);
      return next;
    });
  }, []);
  const colour = useCallback((folder, accountId) => setColoring({ folder, accountId }), []);
  // A folder action from the held folder's sheet (drawer/FolderOpSheet.jsx): { op, folder, accountId }.
  const [folderOp, setFolderOp] = useState(null);
  // Whether the held folder sits in its account's Trash (only Delete permanently there). Known for
  // the account in front; elsewhere the engine refuses a Move to Trash of a folder already in it.
  const inTrash = (held) => {
    if (!held || held.accountId !== account?.id) return false;
    const bin = (folders || []).find((f) => String(f.specialUse || '').toLowerCase() === '\\trash');
    return Boolean(bin && held.folder.path.startsWith(`${bin.path}${held.folder.delimiter || bin.delimiter || '/'}`));
  };
  // Folded accounts and pinned folders, kept on the device (drawer/folderState.js). A folded account
  // draws its pinned folders and the open one only.
  const [folded, setFolded] = useState(readFolded);
  const [pinned, setPinned] = useState(readPinned);
  const toggleFolded = useCallback((id) => setFolded((now) => {
    const next = toggledFolded(now, id);
    writeFolded(next);
    return next;
  }), []);
  const togglePin = useCallback((id, path) => setPinned((now) => {
    const next = toggledPin(now, id, path);
    writePinned(next);
    return next;
  }), []);
  const isFolded = !allInboxes && account?.id != null && folded[account.id] === true;
  const pins = (account && pinned[account.id]) || [];
  // Desktop's Pinned only folder mode: Inbox, the pins and the open folder, the rest behind More folders.
  const pinnedOnly = useMobileStore((s) => s.prefs.sidebarFolders) === 'pinned';
  const [showAll, setShowAll] = useState(false);
  const plan = pinnedOnly && !isFolded ? visibleFolderPaths({ mode: 'pinned', mailboxes: folders, pinned: pins, activePath: activeFolder }) : null;
  const keep = isFolded ? foldedFolderPaths({ mailboxes: folders, pinned: pins, activePath: activeFolder }) : plan && !showAll ? plan.shown : null;
  const shownFolders = keep ? folders.filter((f) => keep.has(f.path)) : folders;
  // Customize Sidebar (drawer/DrawerCustomize.jsx): desktop's hidden map, where the shortcuts sit
  // and the bottom bar.
  const hidden = useMobileStore((s) => s.prefs.sidebarHidden) || {};
  const shortcutsAt = useMobileStore((s) => s.prefs.sidebarShortcutsAt) === 'bottom' ? 'bottom' : 'top';
  const footerShown = useMobileStore((s) => s.prefs.sidebarFooter) !== false;
  const [customizing, setCustomizing] = useState(false);
  const shown = (key) => hidden[key] !== true;
  const accountName = account?.displayName && account.displayName !== account.email ? account.displayName : account?.email;
  // Desktop's shortcuts: Insights, the views, Notes to Self, Contacts (Sidebar.jsx `shortcutsBlock`).
  const shortcutRow = (key, onOpen, attr, Icon, label) => onOpen && shown(key) && (
    <button type="button" className="mv-folder" {...{ [attr]: '' }} onClick={onOpen}>
      <span className="mv-folder__icon"><Icon size={16} aria-hidden="true" /></span>
      <span className="mv-folder__name">{t(label)}</span>
    </button>
  );
  const insightsRow = shortcutRow('insights', onInsights, 'data-mv-insights-open', BarChart3, 'insights.title');
  const notesRow = shortcutRow('notes', onNotes, 'data-mv-notes-open', StickyNote, 'notes.title');
  const contactsRow = shortcutRow('contacts', onContacts, 'data-mv-contacts-open', Users, 'contacts.title');
  const shortcutsBlock = (insightsRow || notesRow || contactsRow || (onView && shown('views'))) ? (
    <div className={`mv-drawer__shortcuts mv-drawer__shortcuts--${shortcutsAt}`} data-mv-shortcuts>
      {insightsRow}
      {onView && shown('views') && (views.length > 0 || onEditViews || onNewView) && (
        <div className={`mv-drawer__local mv-drawer__views${hidingViews ? ' mv-drawer__views--hiding' : ''}`} data-mv-views>
          <div className="mv-drawer__heading-row">
            <h3 className="mv-drawer__heading">{t('views.section')}</h3>
            {onHideViews && views.length > 0 && (
              <Button variant="ghost" size="touch" icon data-mv-views-hide aria-pressed={hidingViews} aria-label={t('list.hideViewMail')} title={t(hidingViews ? 'list.hideViewMailOn' : 'list.hideViewMailOff')} onClick={onHideViews}>
                <EyeOff size={16} aria-hidden="true" />
              </Button>
            )}
            {onEditViews && (
              <Button variant="ghost" size="touch" icon data-mv-views-edit aria-label={t('views.edit')} title={t('views.edit')} onClick={onEditViews}>
                <Pencil size={16} aria-hidden="true" />
              </Button>
            )}
            {onNewView && (
              <Button variant="ghost" size="touch" icon data-mv-views-new aria-label={t('views.new')} title={t('views.new')} onClick={onNewView}>
                <Plus size={16} aria-hidden="true" />
              </Button>
            )}
          </div>
          {views.map((v) => (
            <button key={v.id} type="button" className={v.id === activeView ? 'mv-folder mv-folder--active' : 'mv-folder'} aria-current={v.id === activeView ? 'true' : undefined} data-mv-view-open={v.id} onClick={() => onView(v)}>
              <span className="mv-folder__icon"><ViewIcon icon={v.icon} size={16} /></span>
              <span className="mv-folder__name" dir="auto">{viewLabel(v, t)}</span>
              <ViewCount badge={viewBadge(countMode, viewCounts[v.id], viewUnread[v.id])} />
            </button>
          ))}
        </div>
      )}
      {notesRow}
      {contactsRow}
    </div>
  ) : null;
  return (
    <>
      <Sheet kind="drawer" label={t('mobile.drawer.title')} onClose={onClose} still={still} className={`mv-drawer-density-${density}`}>
        <div className="mv-drawer__head">
          <DrawerHead account={account} allInboxes={allInboxes} group={inboxGroup} onSwitchAccount={onSwitchAccount} />
          {!allInboxes && account && folders.length > 0 && (
            <Button
              variant="ghost"
              size="touch"
              icon
              data-mv-drawer-fold
              aria-expanded={!isFolded}
              aria-label={t(isFolded ? 'sidebar.showFoldersOf' : 'sidebar.hideFoldersOf', { name: accountName })}
              onClick={() => toggleFolded(account.id)}
            >
              {isFolded ? <ChevronRight size={16} className="mv-drawer__chevron" aria-hidden="true" /> : <ChevronDown size={16} className="mv-drawer__chevron" aria-hidden="true" />}
            </Button>
          )}
          <Button variant="ghost" size="touch" icon data-mv-drawer-close data-mv-back aria-label={t('common.close')} onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </Button>
        </div>
        {shortcutsAt === 'top' && shortcutsBlock}
        {allInboxes ? (
          <>
            <ul className="mv-folders">
              <li>
                <button type="button" className={inboxGroup || activeView ? 'mv-folder' : 'mv-folder mv-folder--active'} aria-current={inboxGroup || activeView ? undefined : 'true'} data-mv-drawer-all-inboxes onClick={(inboxGroup || activeView) && onAllInboxes ? onAllInboxes : onClose}>
                  <span className="mv-folder__icon"><AllInboxesIcon size={16} /></span>
                  <span className="mv-folder__name">{t('sidebar.allInboxes')}</span>
                </button>
              </li>
            </ul>
            <GroupedAccounts accounts={accounts} unread={unread} rowAs="div" onOpenGroup={onOpenGroup} activeGroup={activeView ? null : inboxGroup} renderAccount={(a) => (
              <AccountSection key={a.id} account={a} expanded={open.includes(a.id)} onToggle={toggle} onSelectIn={onSelectIn} onHold={colour} pinned={pinned[a.id]} />
            )} />
          </>
        ) : folders.length === 0 ? (
          <p className="mv-drawer__empty">{t('mobile.drawer.empty')}</p>
        ) : (
          <>
            <FolderList folders={shownFolders} accountId={account?.id} pinned={pins} activeFolder={markedFolder} draftsPath={draftsPath} drafts={drafts} onSelect={onSelect} onHold={(folder) => colour(folder, account?.id)} />
            {plan && plan.hiddenCount > 0 && (
              <button type="button" className="mv-folder mv-drawer__more" aria-expanded={showAll} data-mv-more-folders onClick={() => setShowAll((v) => !v)}>
                <span className="mv-folder__icon">{showAll ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}</span>
                <span className="mv-folder__name">{showAll ? t('sidebar.fewerFolders') : t('sidebar.moreFolders', { count: plan.hiddenCount })}</span>
              </button>
            )}
          </>
        )}
        {onDrafts && !draftsPath && (
          <div className="mv-drawer__local">
            <button type="button" className="mv-folder" data-mv-drafts onClick={onDrafts}>
              <span className="mv-folder__icon"><File size={16} aria-hidden="true" /></span>
              <span className="mv-folder__name">{t('mobile.drafts.title')}</span>
              {drafts > 0 && (
                <span className="mv-folder__count" aria-label={t('mobile.drafts.count', { count: drafts })}>{drafts}</span>
              )}
            </button>
          </div>
        )}
        {onFollowUps && followUps > 0 && (
          <div className="mv-drawer__local">
            <button type="button" className="mv-folder" data-mv-followups-open onClick={onFollowUps}>
              <span className="mv-folder__icon"><Bell size={16} aria-hidden="true" /></span>
              <span className="mv-folder__name">{t('mobile.followUp.title')}</span>
              {followUpsDue > 0 && (
                <span className="mv-folder__count" aria-label={t('mobile.followUp.count', { count: followUpsDue })}>{followUpsDue}</span>
              )}
            </button>
          </div>
        )}
        {shortcutsAt === 'bottom' && shortcutsBlock}
        <div className="mv-drawer__local mv-drawer__footer">
          {onSettings && (
            <button type="button" className="mv-folder" data-mv-settings onClick={onSettings}>
              <span className="mv-folder__icon"><Settings size={16} aria-hidden="true" /></span>
              <span className="mv-folder__name">{t('mobile.settings.title')}</span>
            </button>
          )}
          {/* Desktop's bottom bar: Focus (FocusSession.jsx) and the privacy switch (privacy.jsx). */}
          {footerShown && onFocus && (
            <button type="button" className="mv-folder" data-mv-focus-open onClick={onFocus}>
              <span className="mv-folder__icon"><Timer size={16} aria-hidden="true" /></span>
              <span className="mv-folder__name">{t('focus.title')}</span>
            </button>
          )}
          {footerShown && <PrivacyToggle />}
          <button type="button" className="mv-folder" data-mv-drawer-customize-open onClick={() => setCustomizing(true)}>
            <span className="mv-folder__icon"><SlidersHorizontal size={16} aria-hidden="true" /></span>
            <span className="mv-folder__name">{t('sidebar.customize.open')}</span>
          </button>
        </div>
      </Sheet>
      {coloring && <FolderColorSheet folder={coloring.folder} accountId={coloring.accountId} pinned={(pinned[coloring.accountId] || []).includes(coloring.folder.path)} onTogglePin={() => togglePin(coloring.accountId, coloring.folder.path)} inTrash={inTrash(coloring)} onFolderOp={(op) => { setFolderOp({ op, ...coloring }); setColoring(null); }} onClose={() => setColoring(null)} />}
      {customizing && (
        <DrawerCustomize
          available={['insights', 'views', 'notes', 'contacts'].filter((k) => ({ insights: onInsights, views: onView, notes: onNotes, contacts: onContacts })[k])}
          accounts={accounts}
          onClose={() => setCustomizing(false)}
        />
      )}
      {folderOp && <FolderOpSheet op={folderOp.op} accountId={folderOp.accountId} folder={folderOp.folder} onDone={() => setFolderOp(null)} onClose={() => setFolderOp(null)} />}
    </>
  );
}
