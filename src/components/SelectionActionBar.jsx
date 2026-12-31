import { useDeleteShortcut } from "../ui/mail/VisibleMail.js";
import { quickActionAvailability } from "../utils/quickActionAvailability";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useSelectionStore } from "../stores/selectionStore";
import { useMessageListStore } from "../stores/messageListStore";
import { useSearchStore } from "../stores/searchStore";
import { searchedRows } from "../stores/searchRows";
import { MoveToFolderDropdown } from "./MoveToFolderDropdown";
import { SnoozePicker } from "./SnoozePicker";
import { phonePurgeClause, serverDeleteClause, describeReaderDelete, describeVaultRemoval } from "../utils/custodyCopy";
import { serverDeleteDispositionOf } from "../utils/deleteDisposition";
import { useTagStore } from '../stores/tagStore';
import { useMailStore } from "../stores/mailStore";
import { useExportStore } from "../stores/exportStore";
import { QuickActions } from "./QuickActions";
import { SelectionBarFrame } from "./SelectionBarFrame";
import { useQuickActionConfiguration } from "../hooks/useQuickActionConfiguration";
import { useSettingsStore } from "../stores/settingsStore";
import {
  resolveEmailLocation,
  selectionKey,
} from "../stores/slices/unifiedHelpers";
import { isRowArchived, savedMailboxes, selectionFacts } from "../utils/quickActionFacts";
import { resolveSelection } from "../stores/selectionRows";
import { describeQuickAction } from "../utils/quickActionCatalog";
import { deletesEverywhere, runMessageAction } from "../utils/messageActions";
import { withNotSpam } from "../utils/quickActions";
import { NotSpamButton } from "./NotSpamButton";
import { DeleteConfirmModal } from "./DeleteConfirmModal";
import { useDeleteConfirmation } from "../hooks/useDeleteConfirmation";
import { isBackedUp, useBackupScan } from "./email/MessageStateIcon";
import { t, tErr, useT } from "../i18n/index.js";
import { exportEml } from "../services/workflows/exportEml";
import { accountsCanPutBack } from "../stores/slices/putBack";
import { DockSlot } from "./ui/ToastDock";
import { withArchiveNote } from './archiveNote';

const EMPTY_ARRAY = Object.freeze([]);

// The lists the bar already reads, ahead of the registry's pool: the mail
// store's own containers register where the store is created.
function loadedRows() {
  const s = useMailStore.getState();
  return [
    ...(s.sortedEmails || []),
    ...(s.emails || []),
    ...(s.localEmails || []),
    ...(s.sentEmails || []),
    ...searchedRows(useSearchStore.getState()),
  ];
}

export function SelectionActionBar() {
  const t = useT();
  const { config } = useQuickActionConfiguration("selection");
  const selectedEmailIds = useSelectionStore((s) => s.selectedEmailIds);
  const archivedEmailIds = useMessageListStore((s) => s.archivedEmailIds);
  const clearSelection = useSelectionStore((s) => s.clearSelection);
  const saveSelectedLocally = useSelectionStore((s) => s.saveSelectedLocally);
  const markSelectedAsRead = useSelectionStore((s) => s.markSelectedAsRead);
  const markSelectedAsUnread = useSelectionStore((s) => s.markSelectedAsUnread);
  const deleteSelectedFromServer = useSelectionStore((s) =>
    s.deleteSelectedFromServer
  );
  const purgeSelectedEverywhere = useSelectionStore((s) =>
    s.purgeSelectedEverywhere
  );
  const removeLocalEmails = useSelectionStore((s) => s.removeLocalEmails);
  const getSelectionSummary = useSelectionStore((s) => s.getSelectionSummary);
  const applyTagToRows = useTagStore((s) => s.applyTagToRows);
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const serverEmails = useMailStore((s) => s.emails);
  const localEmails = useMailStore((s) => s.localEmails);
  const sentEmails = useMailStore((s) => s.sentEmails);
  // A search hit can name a message no loaded list holds. Without this pool a
  // key ticked in the search results resolved to no row at all, so the bar
  // read the selection as unresolvable and greyed out mark read/unread,
  // delete from server and delete everywhere over a selection the user had
  // just made.
  const searchResults = useSearchStore(searchedRows);
  const backupScan = useBackupScan();

  // Which confirm was requested ('server', 'everywhere' or 'unarchive'), as
  // `{ mode }`: one modal shows the copy of whichever button raised it, read
  // from the selection as it stands. null means the modal is closed.
  const deleteConfirmation = useDeleteConfirmation();
  const deleteMode = deleteConfirmation.pending?.mode ?? null;
  const setDeleteMode = (mode, onCancel) => deleteConfirmation.request({ mode, onCancel });
  const [showMoveDropdown, setShowMoveDropdown] = useState(false);
  const [snoozeRect, setSnoozeRect] = useState(null);
  const [moveLeft, setMoveLeft] = useState(0);
  const moveButtonRef = useRef(null);
  const barRef = useRef(null);
  const selectionLabelRef = useRef(null);
  const [inlineAvailableWidth, setInlineAvailableWidth] = useState(null);

  const hasSelection = selectedEmailIds.size > 0;

  // Dismiss delete confirmation when selection changes
  useEffect(() => {
    deleteConfirmation.dismiss();
  }, [selectedEmailIds]);

  const summary = useMemo(() => {
    if (!hasSelection) return { threads: 0, emails: 0 };
    return getSelectionSummary();
  }, [hasSelection, selectedEmailIds, getSelectionSummary]);

  // The bar holds selection KEYS, not messages, so the rows are resolved back
  // by the same key the checkbox wrote (resolveSelection), over every pool a
  // row lives in: a saved view's or a search's rows are in no folder list.
  // Matching on uid alone would pull a second account's message into a
  // unified selection. A key no row holds cannot be exported (the exporter
  // needs the row), and the dialog's own heading counts what it is actually
  // about to export. Nothing at all says so rather than doing nothing.
  const exportSelected = () => {
    const state = useMailStore.getState();
    const messages = resolveSelection(selectedEmailIds, state, { rows: loadedRows() })
      .resolved.filter((row) => !row.offScreen).map((row) => row.email);
    if (messages.length) useExportStore.getState().openExport({ messages });
    else useMailStore.setState({ error: t("selection.exportNothing") });
  };

  // Every selected key, loaded or not: a tag needs only where the message is.
  const tagSelected = async (tagId) => {
    const state = useMailStore.getState();
    const { resolved } = resolveSelection(selectedEmailIds, state, { rows: loadedRows() });
    let tagged = false;
    try {
      tagged = await applyTagToRows(
        resolved.map(({ email, location, offScreen }) => (offScreen ? { email, location, offScreen } : { email, location })),
        tagId,
      );
    } catch (e) {
      console.error("Selection tag failed:", e);
    }
    if (!tagged) useMailStore.setState({ error: t("selection.tagFailed") });
  };

  // `report` (the catalog key of the failure text) for the actions that
  // destroy or move a message: those refuse a row they cannot place (which
  // account, which folder) rather than guess, and the whole selection stays
  // put. Console-only, that reads as a button that does nothing. Mark and save
  // skip such a row instead, so they keep the log line.
  const handleAction = async (action, { report = null } = {}) => {
    try {
      await action();
    } catch (e) {
      console.error("Selection action failed:", e);
      if (report) {
        useMailStore.setState({ error: t(report, { err: tErr(e) }) });
      }
    }
  };

  // The dropdown cannot live inside the bar's inner div: that div scrolls
  // horizontally on a narrow window (`overflow-x-auto`), and per CSS an
  // auto overflow-x makes overflow-y auto too, so the box above the bar was
  // clipped away: it mounted, measured non-zero, and nothing on screen took
  // the click. It hangs off the fixed wrapper instead, like the delete
  // popover, and carries the Move button's own offset as its `left`.
  const toggleMoveDropdown = () => {
    if (showMoveDropdown) {
      setShowMoveDropdown(false);
      return;
    }
    // Which verbs are inline is configuration: by default Move is a menu
    // entry, so `moveButtonRef` points into the popover that closes as this
    // runs, and measuring it anchored the dropdown to wherever that panel sat
    // — 188px left of the trigger on a 1200px window. Measure whatever the
    // user actually pressed inside the bar.
    const bar = barRef.current;
    const anchor = bar?.contains(moveButtonRef.current)
      ? moveButtonRef.current
      : bar?.querySelector(".quick-actions-trigger");
    const rect = anchor?.getBoundingClientRect();
    setMoveLeft(rect && bar ? rect.left - bar.getBoundingClientRect().left : 0);
    setShowMoveDropdown(true);
  };

  const handleDelete = (onCancel) => {
    setDeleteMode("server", onCancel);
  };

  const handleDeleteEverywhere = (onCancel) => {
    setDeleteMode("everywhere", onCancel);
  };
  const handleDeleteUnarchive = (onCancel) => setDeleteMode("unarchive", onCancel);

  const confirmDelete = () => {
    const mode = deleteMode;
    deleteConfirmation.dismiss();
    if (mode === "unarchive") handleAction(handleUnarchive, { report: "list.unarchiveFailed" });
    else {handleAction(
        mode === "everywhere"
          ? purgeSelectedEverywhere
          : deleteSelectedFromServer,
        { report: "list.deleteFailed" },
      );}
  };

  const handleUnarchive = async () => {
    const state = useMailStore.getState();
    // One call: grouped per (account, mailbox) into one vault delete each.
    const targets = selectedRows
      .filter((email) => isRowArchived(email, state))
      .map((email) => ({ uid: email.uid, location: resolveEmailLocation(email, state) }))
      .filter((target) => target.location);
    // A refusal reaches handleAction, which reports it; the selection stays.
    if (targets.length) await removeLocalEmails(targets);
    clearSelection();
  };

  // Lead with the message count, not the conversation count: every button on
  // this bar acts per message, and so does the bulk modal — which reads "65
  // emails selected" off the same selection. Leading with threads made the two
  // disagree on screen ("52 selected (65 emails)") about a run that touches 65.
  const selectionLabel = summary.threads === 1 || summary.threads === summary.emails
    ? t("selection.selected", { summary: summary.emails })
    : t("selection.selectedConversations", {
      summary: summary.emails,
      summary2: summary.threads,
    });

  useEffect(() => {
    if (!hasSelection || !barRef.current) return undefined;
    const measure = () => {
      const width = barRef.current?.getBoundingClientRect().width || 0;
      const labelWidth =
        selectionLabelRef.current?.getBoundingClientRect().width || 0;
      setInlineAvailableWidth(width ? Math.max(34, width - labelWidth - 86) : null);
    };
    measure();
    const observer = typeof ResizeObserver === "function"
      ? new ResizeObserver(measure)
      : null;
    observer?.observe(barRef.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hasSelection, selectionLabel]);

  // What the confirmation is about to destroy, in the same two units as the
  // label above. A conversation row is one checkbox over several messages, so
  // a bare message count reads as wrong to whoever ticked two boxes — say both
  // numbers whenever they differ.
  const deleteScope = summary.threads === summary.emails
    ? t("common.emailCount", { count: summary.emails })
    : t("selection.emailsInConversations", {
      emails: summary.emails,
      count: summary.threads,
    });

  // The messages behind the selection, in selection order: the rows a pool
  // holds, and the ones only the selection's snapshot names (a view selected
  // past the rows it renders, the bulk modal's range), so the bar's actions
  // stay live over a selection the list never rendered. A key with no
  // evidence behind it leaves the selection unresolved, as before.
  const selectedRows = useMemo(() => {
    const state = useMailStore.getState();
    const rows = [
      ...(sortedEmails || []),
      ...(serverEmails || []),
      ...(localEmails || []),
      ...(sentEmails || []),
      ...(searchResults || []),
    ];
    return resolveSelection(selectedEmailIds, state, { rows })
      .resolved.filter((row) => !row.keyOnly).map((row) => row.email);
  }, [selectedEmailIds, sortedEmails, serverEmails, localEmails, sentEmails, searchResults]);
  const allSelectionRows = useMemo(
    () => [
      ...(sortedEmails || []),
      ...(serverEmails || []),
      ...(localEmails || []),
      ...(sentEmails || []),
      ...(searchResults || []),
    ],
    [sortedEmails, serverEmails, localEmails, sentEmails, searchResults],
  );
  // What the ticked messages are, as the bar's buttons and its confirmation
  // read them: the selection's keys, its rows the loaded lists (and search)
  // resolve, every loaded row, the open folder's archived uids, and whether
  // the backup drive holds any of them (the scan the rows already read).
  const facts = selectionFacts(
    selectedEmailIds,
    selectedRows,
    allSelectionRows,
    archivedEmailIds,
    useMailStore.getState(),
    { backedUp: selectedRows.some((email) => isBackedUp(email, backupScan) === true) },
  );
  const {
    archivedCount,
    totalCount,
    locations,
    localFolder,
    serverActions: allServerBacked,
    junkPath: selectionJunkPath,
  } = facts;
  const hasUnread = facts.has.markRead;
  const selectionKeys = [...selectedEmailIds];
  const everywhere = deletesEverywhere(useSettingsStore((s) => s.deleteAction), facts);
  useDeleteShortcut("selection", (event) => {
    const action = facts.localOnly && !localFolder ? "unarchive" : "deleteServer";
    const { disabled, hidden } = quickActionAvailability("selection", { action }, facts);
    if (disabled || hidden || !facts.resolved) return false;
    if (action === "unarchive") handleDeleteUnarchive(event?.detail?.onCancel);
    else if (everywhere) handleDeleteEverywhere(event?.detail?.onCancel);
    else handleDelete(event?.detail?.onCancel);
    return true;
  });

  // What a button does on the selection, for runMessageAction. Which
  // buttons are on offer is the view's.
  const actionCtx = {
    hasUnread,
    deletesEverywhere: everywhere,
    pickSnooze: event => setSnoozeRect(event.currentTarget.getBoundingClientRect()),
    setRead: read => handleAction(read ? markSelectedAsRead : markSelectedAsUnread),
    archive: () => handleAction(saveSelectedLocally),
    unarchive: () => handleDeleteUnarchive(),
    delete: () => handleDelete(),
    deleteServer: () => handleDelete(),
    deleteEverywhere: () => handleDeleteEverywhere(),
    export: exportSelected,
    exportEml: () => exportEml(selectedRows, useMailStore.getState()).catch(error => useMailStore.setState({ error: tErr(error) })),
    moveTo: mailbox => handleAction(() => useMailStore.getState().moveEmails(selectionKeys, mailbox), { report: "list.moveFailed" }),
    pickFolder: toggleMoveDropdown,
    spam: () => handleAction(() => useMailStore.getState().moveEmails(selectionKeys, selectionJunkPath), { report: "list.spamFailed" }),
    notSpam: () => handleAction(() => useMailStore.getState().moveEmails(facts.spamKeys, "INBOX"), { report: "list.moveFailed" }),
    setFlagged: flagged => handleAction(() => useMailStore.getState().setSelectedFlagged(flagged)),
    tag: tagSelected,
  };
  const runAction = (entry, event) => runMessageAction(entry, actionCtx, event);

  // What each confirm says, by the button that raised it.
  const serverLabel = localFolder ? t("common.delete") : t("rowMenu.deleteServer");
  const confirmCopy = {
    unarchive: () => describeVaultRemoval(selectedRows.some((email) =>
      isRowArchived(email, useMailStore.getState()) &&
      (email.source === "local-only" || email._origin === "local-only"))),
    everywhere: () => ({
      title: t("rowMenu.deleteEverywhere"),
      description: withArchiveNote(phonePurgeClause()
        ? t("selection.deleteServer2", { deleteScope, vaultClause: phonePurgeClause() })
        : t("selection.deleteServerVaultBackupDrive", { deleteScope })),
      confirmLabel: t("rowMenu.deleteEverywhere"),
    }),
    server: () => ({
      title: serverLabel,
      description: localFolder
        ? describeReaderDelete({ localFolder })
        : t("selection.deleteServer2", {
          deleteScope,
          vaultClause: serverDeleteClause(
            totalCount,
            archivedCount,
            serverDeleteDispositionOf(
              locations.filter((_, i) => selectedRows[i]?.source !== "local-only"),
              useMailStore.getState(),
            ),
            { putBack: accountsCanPutBack(locations, useMailStore.getState()) },
          ),
        }),
      confirmLabel: serverLabel,
    }),
  };

  return (
    <AnimatePresence>
      {hasSelection && (
        <DockSlot key="selection-bar" position="bottom-center" order={0} fill foldSlot="select-bar">
        <motion.div
          ref={barRef}
          data-testid="selection-action-bar"
          initial={{ y: 80, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 80, opacity: 0 }}
          transition={{ type: "spring", damping: 25, stiffness: 300 }}
          className="flex justify-center pointer-events-none"
        >
          <SelectionActionBarView
            rows={selectedRows}
            keys={selectedEmailIds}
            config={config}
            label={selectionLabel}
            facts={facts}
            labelRef={selectionLabelRef}
            inlineAvailableWidth={inlineAvailableWidth}
            moveButtonRef={moveButtonRef}
            moveOpen={showMoveDropdown}
            onAction={runAction}
            onActionStart={deleteConfirmation.onActionStart}
            onClear={clearSelection}
          />

          {/* Move dropdown: a sibling of the scrolling bar, not a child of it */}
          {showMoveDropdown && (
            <div
              className="absolute bottom-full mb-2 pointer-events-auto"
              style={{ left: moveLeft }}
            >
              <MoveToFolderDropdown
                uids={[...selectedEmailIds]}
                accountId={facts.accountId ? locations[0]?.accountId : null}
                currentMailbox={facts.mailbox ? locations[0]?.mailbox : null}
                returnFocusRef={moveButtonRef}
                onClose={() => setShowMoveDropdown(false)}
              />
            </div>
          )}
          {snoozeRect && (
            <SnoozePicker
              keys={selectionKeys}
              anchorRect={{ left: snoozeRect.left, bottom: Math.max(8, snoozeRect.top - 300) }}
              onClose={() => setSnoozeRect(null)}
            />
          )}
        </motion.div>
        </DockSlot>
      )}
      <DeleteConfirmModal
        pending={deleteMode === null ? null : {
          // Skippable only when every ticked row is a server copy the delete
          // journals an undo for. One local-only row in the selection and the
          // same button destroys the only copy there is, which is the line
          // this preference does not cross — `allServerBacked` is the same
          // test the bar already uses to decide the action is offered at all.
          // A local folder's delete keeps a deleted-bin copy, so it may skip.
          confirmOptional: deleteMode === "server" && (allServerBacked || localFolder),
          everywhere: deleteMode === "everywhere",
          executor: confirmDelete,
          onCancel: deleteConfirmation.pending?.onCancel,
          copy: confirmCopy[deleteMode](),
          desktopRows: deleteMode === "unarchive"
            ? selectedRows.filter(row => isRowArchived(row, useMailStore.getState()))
            : selectedRows,
          desktopScope: selectedRows,
        }}
        onClose={deleteConfirmation.modalProps.onClose}
      />
    </AnimatePresence>
  );
}

// The bar itself: the count, the configured actions and Clear, over the
// selected `rows`. SelectionActionBar floats it over the list and hands in the
// selection's `keys`, `facts` and what each button does (`onAction`).
// Settings' sample bar passes rows and `preview`: it sits in the page and
// every action is a no-op. Rows need `_accountId`, `_mailbox` and `source` for
// their actions to read as available.
export function SelectionActionBarView({
  rows: selectedRows,
  keys,
  config,
  label,
  facts,
  preview = false,
  onAction,
  onActionStart,
  onClear,
  labelRef,
  inlineAvailableWidth,
  moveButtonRef,
  moveOpen: showMoveDropdown = false,
}) {
  const t = useT();
  const localLabels = useTagStore((s) => s.tags) || EMPTY_ARRAY;
  const selectedEmailIds = keys || new Set(
    selectedRows.map((email) => selectionKey(email, useMailStore.getState())),
  );
  const state = useMailStore.getState();
  const targetFacts = facts || selectionFacts(
    selectedEmailIds,
    selectedRows,
    selectedRows,
    new Set(selectedRows.filter((email) => email.isArchived).map((email) => email.uid)),
    state,
  );
  const ctx = {
    tags: localLabels,
    templates: EMPTY_ARRAY,
    folders: (accountId) => savedMailboxes(state, accountId),
  };
  const shownConfig = withNotSpam(config, targetFacts.inSpam);
  const selectionDescriptors = shownConfig.entries.map((entry) => ({
    ...describeQuickAction("selection", entry, targetFacts, ctx),
    buttonRef: entry.action === "move" ? moveButtonRef : undefined,
    expanded: entry.action === "move" ? showMoveDropdown : undefined,
    onActivate: preview ? () => {} : (event) => onAction(entry, event),
  }));
  // Where not one action fits with its words, icons: until the room or the words change.
  const wordsIn = `${inlineAvailableWidth}|${selectionDescriptors.map((item) => item.hidden ? "" : item.label).join("|")}`;
  const [tooTight, setTooTight] = useState(null);
  const iconsOnly = config.selectionDisplay === "icon-only" || tooTight === wordsIn;

  return (
    <SelectionBarFrame
      label={label ?? t("selection.selected", { summary: selectedRows.length })}
      labelRef={labelRef}
      preview={preview}
      clearTitle={t("selection.clearSelection")}
      onClear={onClear}
    >
      <NotSpamButton config={shownConfig} descriptors={selectionDescriptors} labelled onActionStart={onActionStart} />
      <QuickActions
        surface="selection"
        config={shownConfig}
        descriptors={selectionDescriptors}
        display={iconsOnly ? "icon-only" : config.selectionDisplay || "icon-label"}
        inlineLimit={iconsOnly
          ? undefined
          : config.selectionActionLimit || 3}
        inlineAvailableWidth={inlineAvailableWidth}
        onNoneFit={() => setTooTight(wordsIn)}
        className="quick-actions-selection min-w-0"
        identity={[...selectedEmailIds].join("|")}
        onActionStart={onActionStart}
        preview={preview}
      />
    </SelectionBarFrame>
  );
}
