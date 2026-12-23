import React from 'react';
import { Mail, CheckSquare, Square, Users, RotateCcw } from 'lucide-react';
import { useT } from '../../i18n';
import {
  ControlToolbar,
  ControlToggle,
  ReviewMailList,
  EditMessages,
} from '../../components/ui/primitives.js';
import { MailListHeaderTools } from '../../components/MailListHeaderTools';
import { Button } from '../../components/ui/Button';
import { HideViewMailButton } from '../../components/HideViewMailButton';
import { ListViewSwitch, TimelineToggle } from '../../components/email/ListModeControls';
import { DeskSelect, DeskFilters } from './ListTools';
import { deskText } from './translate';

export function ListHeaderActions({
  isExplorer,
  searchActive,
  viewMode,
  unreadOnly,
  toggleUnreadOnly,
  timelineVisible,
  toggleTimelineVisible,
  noTimeline,
  emailListGrouping,
  setEmailListGrouping,
  viewConfig,
  activeView,
  hideToggleOffered,
  clearViewOverride,
  setListView,
  setShowSearch,
  selectedEmailIds,
  clearSelection,
  setEditingList,
  editingList,
  onOpenMail,
  activeViewId,
  showSearch,
  searchMailbox,
  extra,
  setExtra,
  leaveSearch,
  hits,
}) {
  return (
    <div className="desk-list-tools">
      {ReviewMailList && !editingList && (
        <DeskSelect
          active={selectedEmailIds.size > 0}
          toggle={() => {
            if (editingList || selectedEmailIds.size) {
              clearSelection();
              setEditingList(false);
            } else setEditingList(true);
          }}
        />
      )}
      <MailListHeaderTools
        onOpenMail={onOpenMail}
        explorer={isExplorer}
        searchActive={searchActive && !activeViewId}
        showSearch={showSearch}
        onSearchMailbox={searchMailbox}
        onToggleSearch={() => {
          // closing a box no search ran in gives the Explorer back
          if (showSearch && !searchActive) leaveSearch();
          setShowSearch(!showSearch);
        }}
      />
      {ReviewMailList && (
        <DeskFilters
          {...{
            viewMode,
            unreadOnly,
            toggleUnreadOnly,
            isExplorer,
            timelineVisible,
            toggleTimelineVisible,
            noTimeline,
            emailListGrouping,
            setEmailListGrouping,
            viewConfig,
            activeView,
            hideToggleOffered,
            searchActive,
            extra,
            setExtra,
            hits,
          }}
          resetView={() => clearViewOverride(activeView.id)}
          switchMode={(mode) => {
            if (mode === 'explorer') {
              leaveSearch();
              setShowSearch(false);
            }
            setListView(mode);
          }}
        />
      )}
    </div>
  );
}
export function ListToolbar({
  isExplorer,
  searchActive,
  unreadOnly,
  toggleUnreadOnly,
  timelineVisible,
  toggleTimelineVisible,
  noTimeline,
  emailListGrouping,
  setEmailListGrouping,
  viewConfig,
  activeView,
  hideToggleOffered,
  clearViewOverride,
  setListView,
  setShowSearch,
  selectedEmailIds,
  clearSelection,
  setEditingList,
  editingList,
  allSelected,
  selectAllShown,
  openBulkModal,
  leaveSearch,
}) {
  const t = useT();
  return (
    <ControlToolbar className="mail-list-toolbar" role="toolbar" aria-label={t('workspace.listControls')}>
      {/* Searching has already narrowed the list to the hits, so "select
            messages" means those hits — the bulk modal asks a different
            question (a date range over the whole mailbox) and cannot see the
            search at all. The phone has no bulk modal. */}
      {EditMessages && !isExplorer && emailListGrouping !== 'sender' ? (
        <EditMessages
          active={editingList || selectedEmailIds.size > 0}
          onChange={(next) => {
            if (!next) clearSelection();
            setEditingList(next);
          }}
        />
      ) : (
        <Button
          variant="ghost"
          icon
          size="sm"
          className="shrink-0"
          title={allSelected ? t('workspace.clearSelection') : t('workspace.selectMessages')}
          aria-label={allSelected ? t('workspace.clearSelection') : t('workspace.selectMessages')}
          onClick={() => (allSelected ? clearSelection() : searchActive || import.meta.env.ARIA_PHONE ? selectAllShown() : openBulkModal())}
        >
          {allSelected ? <CheckSquare size={18} className="text-mail-accent-text" /> : <Square size={18} />}
        </Button>
      )}
      <ControlToggle
        type="button"
        data-testid="unread-filter-toggle"
        onClick={toggleUnreadOnly}
        className={`mail-toolbar-button ${unreadOnly ? 'is-active' : ''}`}
        title={unreadOnly ? t('list.showAllMessages') : t('list.showUnreadOnly')}
        aria-pressed={unreadOnly}
      >
        <Mail size={14} />
        <span className="mail-toolbar-label">{t('workspace.unread')}</span>
      </ControlToggle>
      {!isExplorer && (
        <ControlToggle
          type="button"
          onClick={() =>
            setEmailListGrouping(emailListGrouping === 'chronological' ? 'sender' : 'chronological')
          }
          className={`mail-toolbar-button ${emailListGrouping === 'sender' ? 'is-active' : ''}`}
          aria-pressed={emailListGrouping === 'sender'}
          title={emailListGrouping === 'sender' ? t('list.switchChronologicalView') : t('list.groupSender')}
        >
          <Users size={14} />
          <span className="mail-toolbar-label">{t('workspace.senders')}</span>
        </ControlToggle>
      )}
      {!isExplorer && !noTimeline && emailListGrouping === 'chronological' && (
        <TimelineToggle on={timelineVisible} onToggle={toggleTimelineVisible} />
      )}
      {/* Every mode: the hide filters the folder's rows, which the explorer
            draws too. Icon-only at every width, like Reset: its words are its
            name and tooltip, so the labelled toolbar never has to fit them. */}
      {hideToggleOffered && <HideViewMailButton />}
      {/* The switch is pinned to the right edge and always last: the controls
            before it come and go with the mode, and it must not move under the
            pointer when they do. */}
      <ListViewSwitch
        explorer={isExplorer}
        onList={() => setListView('list')}
        onExplorer={() => {
          leaveSearch();
          setListView('explorer');
          setShowSearch(false);
        }}
      >
        {/* Inside a view both buttons switch that view only; Reset takes it
              back to how it was saved. It is there from the start, icon-only
              and disabled until the view differs, so a click on Timeline or
              List never adds a control and never reflows the toolbar. */}
        {viewConfig && (
          <button
            type="button"
            data-testid="view-reset-layout"
            className="mail-toolbar-button"
            disabled={!viewConfig.overridden}
            aria-label={t('views.resetLayout')}
            title={t('views.resetLayoutHint')}
            onClick={() => clearViewOverride(activeView.id)}
          >
            <RotateCcw size={14} />
          </button>
        )}
      </ListViewSwitch>
    </ControlToolbar>
  );
}
export function ListEditBar({
  selectionRows,
  setEmailsSelected,
  selectedEmailIds,
  selKey,
  datesOpen,
  setDatesOpen,
  clearSelection,
  setEditingList,
}) {
  const t = useT();
  return (
    <div className="desk-edit-bar">
      <button
        type="button"
        disabled={!selectionRows.length}
        onClick={() =>
          setEmailsSelected(
            selectionRows,
            !selectionRows.every((email) => selectedEmailIds.has(selKey(email))),
          )
        }
      >
        {selectionRows.length > 0 && selectionRows.every((email) => selectedEmailIds.has(selKey(email)))
          ? deskText('Clear shown')
          : selectionRows.length ? deskText('Select {count} shown', { count: selectionRows.length }) : t('list.hideViewMailSelectAll')}
      </button>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={datesOpen}
        disabled={!selectionRows.length}
        onClick={() => setDatesOpen(true)}
      >
        {deskText('By date')}
      </button>
      <button
        type="button"
        onClick={() => {
          clearSelection();
          setEditingList(false);
        }}
      >
        {t('common.done')}
      </button>
    </div>
  );
}
