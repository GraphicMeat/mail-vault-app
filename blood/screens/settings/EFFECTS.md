# What each setting and button does in Blood

States: **works** (a screen of Blood acts on it), **daemon** (the daemon acts on it; Blood only writes it), **fixed now**,
**left** (with the reason). "works" and "daemon" were found by reading the code, not by trying each in the running app.

"Without the shell" is `shell_there: false`, which is the real program: what only today's app shell can do is not shown.
The checker sets it to true, so the comparison with today's pictures stays whole.

## Settings

| Key | Who acts | State |
|---|---|---|
| `themeMode`, `palette`, `customPalette` | app, frame | works |
| `appFont`, `textScale`, `appIcon`, `language`, `emailViewerTheme` | app, reader | works |
| `viewStyle`, `layoutMode`, `listDensity`, `listPreviewLines`, `emailListStyle`, `emailRowHighlight`, `actionButtonDisplay`, `accountRowMarks.*` | panes, list, sidebar | works |
| `sidebarStyle`, `sidebarAccounts`, `sidebarFolders`, `sidebarDensity`, `sidebarFooter`, `sidebarShortcutsAt`, `sidebarProgressAt`, `sidebarGroupStyle`, `sidebarBackupStatusLocation`, `folderIconStyle`, `viewCountMode`, `viewFolderMode`, `sidebarHidden.*` | sidebar | works |
| `dateFormat`, `customDateFormat`, `timeFormat` | words | works |
| `threadMode`, `threadSortOrder`, `signatureDisplay`, `markAsReadMode`, `markAsReadDelay` | list, reader | works |
| `confirmBeforeDelete`, `deleteAction`, `confirmDeleteEverywhere`, `afterDelete*` | list, reader | works |
| `trackpadSwipeEnabled`, `swipeLeftAction`, `swipeRightAction`, `quickActions` | list | works |
| `keyboardShortcutsEnabled`, `keyboardShortcuts` | every screen | works |
| `searchHistoryLimit`, `filterHistoryPeriodDays`, `topFiltersLimit`, `searchMailboxConcurrency` | find | works |
| `sendDelay`, `undoSendEnabled`, `undoSendDelay`, `spellcheckEnabled`, `emailTemplates`, `composeContextSplit` | compose | works |
| `linkSafetyEnabled`, `linkSafetyClickConfirm`, `trackerBlockingEnabled`, `holdExternalContent` | reader | works |
| `accountColors`, `accountImages`, `accountOrder`, `accountGroups*`, `displayNames`, `signatures`, `aliases`, `sendAsAddresses`, `hiddenAccounts`, `fetchModes`, `fetchMode`, `gravatarEnabled`, `accountListWidth` | accounts, sidebar, list, compose | works |
| `badgeEnabled`, `badgeMode` | sidebar (dock badge) | works |
| `backupNotifyOnSuccess`, `backupNotifyOnFailure`, `updateTrack`, `lifecycleMessages`, `transferHoverEnabled` | storage, start, sidebar | works |
| `customCategories`, `aiSettings` | Cleanup, AI | works |
| `refreshInterval`, `refreshOnLaunch` | refresh worker | daemon |
| `autoDownloadAttachments`, `attachmentReminder`, `logVerbosity`, `daemonAlwaysOn` | daemon | daemon |
| `notificationSettings.*` but `sound`, `viewNotifications` | notify policy | daemon |
| `backupSchedules`, `backupGlobal*`, `backupModes`, `backupMailboxConcurrency`, `snapshot*`, `cleanupRules`, `deletedRetentionDays`, `localCacheDurationMonths`, `transferLimits` | workers | daemon |
| `previewTextRecognition` | none | works: shown switched off with today's "unavailable" words |
| `searchIndexEnabled`, `searchIndexBodies`, `searchIndexAttachments`, `searchIndexImageText` | daemon, once told | fixed now: Blood never sent `search_index.configure`, so the daemon indexed nothing and no switch did anything |
| `composeOpenMode` | none: one window | fixed now: not shown without the shell |
| `tipMessages`, `tipsDone` | none: no daily tips | fixed now: not shown without the shell |
| `notificationSettings.sound` | none: a notification of Blood has no sound | fixed now: not shown without the shell. Playing it needs a Mac order in `macparts` |
| `closeToTray`, `showMenuBar` | shell | works on a Mac: not shown, as today (Blood is a Mac program) |

## Buttons and pages

| What | State |
|---|---|
| Devices: show QR (app, copy), scan, export, import | fixed now: page not listed and not found without the shell (dialogs not ported) |
| Preview sound | fixed now: not shown without the shell |
| Storage location: move, use existing folder, reset | fixed now: not shown without the shell; "Open folder" stays |
| Backup drive: choose, change, reset, reauthorize, remove | fixed now: not shown without the shell; with no drive set the card is not shown |
| Data usage: week, month, year | fixed now: no period to choose without the shell, today's figures stay |
| Archive & delete with a copy on the drive | fixed now: not offered without the shell |
| Cleanup: "Settings" in the header (learned rules, custom categories), and its two search results | fixed now: was missing |
| Check for updates now | works (hands over to today's app) |
| Compose window: reset layout | works |
| Data records: export and check | left: `records_start` needs the folder's bookmark and is refused with today's error. The records' card also holds what does work, so it was not cut apart here |
| Archive & delete: resume a drive job that today's app started | left: attaching needs the shell |
| Every other button of Settings' own pages | works: each press id has a handler |

## Also not in Blood, no setting of its own

- `backup.context` is not sent, so the daemon's idle backups don't know what the person is doing.
- Cleanup and Time Capsule have no row of account pills in the header; Time Capsule draws its own, Cleanup follows the open account.
