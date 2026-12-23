// What the phone does with each thing desktop draws, outside Settings (Settings have their own
// manifest, src/components/settings/settingsManifest.js). Every desktop component file belongs to
// one feature here, and __tests__/featureParity.test.js holds the phone to it:
//
//   on        the shared app reaches its desktop components on both platforms,
//             or the dedicated shippingPhone replacement. `phone` names modules
//             in the separate mobile performance probe when it offers the same feature.
//   todo      the phone should have it and does not yet: `label` is the desktop string the phone
//             will render once it does (an expected failure until then), `why` what it needs
//   skip      left off the phone on purpose, `why` says why; `approved` is Rokas's call
//             (null: not decided yet, true: stays off, false: bring it, then it becomes `todo`)
//   platform  cannot exist on the phone (desktop windows, the vault, macOS keychain, updates)
//
// A desktop entry ending in `/` covers every component file under that folder.

export const STATUSES = Object.freeze(['on', 'todo', 'skip', 'platform']);

const C = (...names) => names.map((n) => (n.startsWith('src/') ? n : `src/components/${n}`));

export const FEATURES = Object.freeze({
  // ---- on the phone ----
  messageList: {
    status: 'on', title: 'Message list',
    desktop: C('EmailList.jsx', 'MailListHeaderTools.jsx', 'EmailRow.jsx', 'EmailListEmpty.jsx', 'EmailListSkeleton.jsx', 'email/ListModeControls.jsx', 'email/MailboxSummary.jsx'),
    phone: ['src/mobile/MessageList.jsx', 'src/mobile/MessageRow.jsx'],
  },
  conversations: {
    status: 'on', title: 'Conversations (grouped and expandable threads)',
    desktop: C('ThreadRow.jsx', 'email/ThreadView.jsx'),
    phone: ['src/mobile/ThreadView.jsx'],
  },
  reader: {
    status: 'on', title: 'Reading a message',
    desktop: C('EmailViewer.jsx', 'email/EmailHeaderComponent.jsx', 'email/EmailSenderInfo.jsx', 'email/EmailPreviewFrame.jsx',
      'email/AddressText.jsx', 'email/CloseViewerButton.jsx', 'email/ReaderHeaderTools.jsx', 'email/EmailActionBar.jsx',
      'email/bodyRendererRegistry.jsx', 'OriginalFrame.jsx', 'ReadDelayProgress.jsx'),
    phone: ['src/mobile/Viewer.jsx'],
  },
  externalContent: {
    status: 'on', title: 'Remote images held back, load on tap',
    desktop: C('email/ExternalContentBar.jsx'),
    phone: ['src/mobile/Viewer.jsx'],
  },
  attachments: {
    status: 'on', title: 'Attachments (open, save, preview)',
    desktop: C('email/AttachmentBar.jsx', 'email/AttachmentPreviewDialog.jsx', 'email/AttachmentViewer.jsx', 'compose/AttachmentChip.jsx'),
    phone: ['src/mobile/AttachmentChip.jsx'],
    why: 'Desktop previews in its own viewer (zoom, hand, selectable PDF text, OCR when on). The phone opens the system previewer (Quick Look), which zooms natively and selects text with Live Text, so it does not take AttachmentViewer.',
  },
  pgp: {
    status: 'on', title: 'OpenPGP status',
    desktop: C('email/PgpStatus.jsx'),
    phone: ['src/mobile/Viewer.jsx'],
  },
  linkSafety: {
    status: 'on', title: 'Link safety check on open',
    desktop: C('LinkSafetyModal.jsx'),
    phone: ['src/mobile/Viewer.jsx'],
  },
  senderDetails: {
    status: 'on', title: 'Sender details and insights',
    desktop: C('email/SenderInfoPopover.jsx', 'SenderInsightsPanel.jsx'),
    phone: ['src/mobile/SenderDetails.jsx'],
  },
  safetyAlerts: {
    status: 'on', title: 'Sender impersonation, reply-to mismatch, link and tracker alerts',
    desktop: C('SenderAlertIcon.jsx', 'ReplyToAlertIcon.jsx', 'LinkAlertIcon.jsx', 'TrackerAlertIcon.jsx', 'SafetyAlertLegend.jsx'),
    phone: ['src/mobile/SenderAlerts.jsx', 'src/mobile/MessageRow.jsx'],
  },
  codeBubble: {
    status: 'on', title: 'One-time code from mail, one tap copy',
    desktop: C('CodeBubble.jsx'),
    phone: ['src/mobile/CodeChip.jsx'],
  },
  quickReplies: {
    status: 'on', title: 'Quick reply chips',
    desktop: C('email/QuickReplyChips.jsx'),
    phone: ['src/mobile/QuickReplies.jsx'],
  },
  compose: {
    status: 'on', title: 'Compose, reply, forward',
    desktop: C('ComposeModal.jsx', 'ComposeLayer.jsx', 'compose/ComposeBubble.jsx', 'compose/DiscardDialog.jsx', 'RecipientField.jsx'),
    phone: ['src/mobile/Compose.jsx', 'src/mobile/RecipientField.jsx'],
  },
  ai: {
    status: 'on', title: 'AI actions in compose',
    desktop: C('ai/AiComposeActions.jsx', 'ai/AiContextPreview.jsx'),
    phone: ['src/mobile/AiActions.jsx'],
  },
  sendLater: {
    status: 'on', title: 'Send later',
    desktop: C('scheduled/SendLater.jsx', 'scheduled/SchedulePicker.jsx'),
    phone: ['src/mobile/SendLater.jsx'],
  },
  followUp: {
    status: 'on', title: 'Follow up reminders',
    desktop: C('FollowUpPinnedRows.jsx', 'scheduled/RemindIfNoReply.jsx'),
    phone: ['src/mobile/FollowUpList.jsx', 'src/mobile/compose/FollowUp.jsx'],
  },
  outbox: {
    status: 'on', title: 'Outbox',
    desktop: C('OutboxTray.jsx'),
    phone: ['src/mobile/Outbox.jsx'],
  },
  undo: {
    status: 'on', title: 'Undo and undo send toasts',
    desktop: C('Toast.jsx', 'UndoToast.jsx', 'UndoSendToast.jsx'),
    phone: ['src/mobile/Toasts.jsx'],
  },
  search: {
    status: 'on', title: 'Search with filter tags',
    desktop: C('SearchBar.jsx', 'SearchTagInput.jsx', 'SearchFilterFields.jsx', 'SearchFilterFieldsView.jsx'),
    phone: ['src/mobile/Search.jsx'],
  },
  saveSearchAsView: {
    status: 'on', title: 'Save a search as a view',
    desktop: C('SaveSearchAsView.jsx'),
    phone: ['src/mobile/SaveSearchView.jsx'],
  },
  tags: {
    status: 'on', title: 'Tags',
    desktop: C('TagChips.jsx', 'tags/TagViews.jsx'),
    phone: ['src/mobile/TagChips.jsx', 'src/mobile/TagSheet.jsx'],
  },
  fields: {
    status: 'on', title: 'Custom fields',
    desktop: C('FieldStrip.jsx', 'fields/FieldViews.jsx'),
    phone: ['src/mobile/FieldStrip.jsx'],
  },
  keep: {
    status: 'on', title: 'Bookmarks (kept email dock)',
    desktop: C('KeepDock.jsx', 'keep/KeepDockView.jsx', 'email/KeepButton.jsx'),
    phone: ['src/mobile/KeepDock.jsx', 'src/mobile/KeepButton.jsx'],
  },
  views: {
    status: 'on', title: 'Saved views',
    desktop: C('SidebarViews.jsx', 'sidebar/SectionFold.jsx', 'sidebar/FoldGlyph.jsx', 'ViewIcon.jsx', 'ViewEditor.jsx', 'ViewPreview.jsx', 'ViewUnavailableState.jsx', 'email/RecipientHeader.jsx'),
    phone: ['src/mobile/ViewResults.jsx', 'src/mobile/settings/Views.jsx'],
  },
  quickActions: {
    status: 'on', title: 'Quick actions wheel',
    desktop: C('QuickActions.jsx', 'QuickActionsWheel.jsx', 'RowQuickActions.jsx', 'NotSpamButton.jsx'),
    phone: ['src/mobile/quickActions/RowWheel.jsx'],
  },
  swipe: {
    status: 'on', title: 'Swipe actions',
    desktop: C('SwipeBackdrop.jsx'),
    phone: ['src/mobile/SwipeRow.jsx'],
  },
  selection: {
    status: 'on', title: 'Multi-select and bulk actions',
    desktop: C('SelectionActionBar.jsx', 'SelectionBarFrame.jsx', 'BulkSelectionBubble.jsx', 'DeleteConfirmModal.jsx', 'ConfirmDialog.jsx'),
    phone: ['src/mobile/selection/SelectionBar.jsx'],
  },
  move: {
    status: 'on', title: 'Move to folder',
    desktop: C('MoveToFolderDropdown.jsx'),
    phone: ['src/mobile/MovePicker.jsx'],
  },
  unsubscribe: {
    status: 'on', title: 'Unsubscribe',
    desktop: C('UnsubscribeHost.jsx'),
    phone: ['src/mobile/settings/Unsubscribe.jsx'],
  },
  chat: {
    status: 'on', title: 'Chat view',
    desktop: C('ChatViewWrapper.jsx', 'ChatBubbleView.jsx', 'ChatSenderList.jsx', 'ChatTopicsList.jsx'),
    phone: ['src/mobile/ChatView.jsx'],
  },
  accountsAndFolders: {
    status: 'on', title: 'Accounts, groups, folders sidebar',
    desktop: C('Sidebar.jsx', 'RefreshIcon.jsx', 'AccountBadge.jsx', 'FolderTree.jsx', 'FolderColorPalette.jsx', 'sidebar/AccountChooser.jsx',
      'sidebar/AccountFolders.jsx', 'sidebar/AccountGroupHeader.jsx', 'sidebar/AccountRows.jsx', 'sidebar/AccountSections.jsx',
      'sidebar/FolderSelector.jsx', 'sidebar/UnifiedFolderList.jsx'),
    phone: ['src/mobile/FolderDrawer.jsx', 'src/mobile/AccountSwitcher.jsx', 'src/mobile/drawer/AccountGroups.jsx', 'src/mobile/drawer/AccountSection.jsx'],
    why: 'One selection rule with desktop (utils/sidebarSelection.js): every row stays drawn, only the mark moves. No unified Sent/Drafts/Trash under All Inboxes: the engine has a unified Inbox only.',
  },
  addAccount: {
    status: 'on', title: 'Add account (IMAP, JMAP, OAuth)',
    desktop: C('AccountModal.jsx', 'account/JmapFields.jsx'),
    phone: ['src/mobile/AddAccount.jsx'],
  },
  offline: {
    status: 'on', title: 'Offline and sync status',
    desktop: C('OfflineBanner.jsx'),
    phone: ['src/mobile/issues/StatusLine.jsx'],
  },
  onboarding: {
    status: 'on', title: 'First-run tour',
    desktop: C('Onboarding.jsx', 'onboarding/OnboardingScreen.jsx', 'onboarding/Splash.jsx', 'onboarding/AccountStep.jsx',
      'onboarding/PremiumGallery.jsx'),
    phone: ['src/mobile/onboarding/Onboarding.jsx'],
  },
  premium: {
    status: 'on', title: 'Premium and billing',
    desktop: C('billing/PlanPicker.jsx', 'PremiumFeaturesLink.jsx'),
    phone: ['src/mobile/Premium.jsx', 'src/mobile/billing/Billing.jsx'],
  },
  settings: {
    status: 'on', title: 'Settings (pages guarded by settingsParity.test.js)',
    desktop: C('SettingsPage.jsx', 'SettingsWindow.jsx', 'UnsavedChangesDialog.jsx'),
    phone: ['src/mobile/Settings.jsx'],
  },
  importFromDesktop: {
    status: 'on', title: 'Set up the phone from desktop (QR)',
    desktop: C('transfer/PhoneQrModal.jsx'),
    phone: ['src/mobile/ImportFromDesktop.jsx'],
  },

  // ---- should come to the phone ----
  bimi: {
    status: 'on', title: 'Brand logos (BIMI) as sender avatars',
    desktop: C('email/BimiLogo.jsx'),
    phone: ['src/mobile/BimiLogo.jsx', 'src/mobile/Viewer.jsx'],
    label: 'bimi.logoAlt',
    why: 'Cheap trust signal on rows and in the viewer.',
  },
  snooze: {
    status: 'on', title: 'Snooze',
    desktop: C('SnoozePicker.jsx'),
    phone: ['src/mobile/SnoozeSheet.jsx', 'src/mobile/Viewer.jsx'],
    label: 'snooze.title',
    why: 'Common phone gesture. Needs the engine to bring mail back (desktop uses its scheduler).',
  },
  folderManagement: {
    status: 'on', title: 'Create, rename, move and delete folders',
    desktop: C('FolderContextMenu.jsx', 'FolderNameDialog.jsx', 'MoveFolderDialog.jsx', 'sidebar/FolderOps.jsx', 'FolderMoveProgress.jsx'),
    phone: ['src/mobile/drawer/FolderOpSheet.jsx', 'src/mobile/drawer/FolderColorSheet.jsx'],
    label: 'sidebar.newSubfolder',
    why: 'Long press a folder in the drawer. IMAP folder ops through the engine.',
  },
  richText: {
    status: 'on', title: 'Rich text formatting and slash menu in compose',
    desktop: C('RichTextEditor.jsx', 'SlashMenu.jsx'),
    phone: ['src/mobile/Compose.jsx', 'src/mobile/compose.js'],
    label: 'editor.bulletList',
    why: 'Bold, italic, lists and links from a format bar, as marks the engine sends as HTML. No slash menu.',
  },
  contactsPicker: {
    status: 'on', title: 'Pick recipients from contacts',
    desktop: C('ContactsPicker.jsx'),
    phone: ['src/mobile/ContactsSheet.jsx', 'src/mobile/RecipientField.jsx'],
    label: 'compose.pickFromContacts',
    why: 'A picker sheet in compose over the people the engine ranks.',
  },
  bugReport: {
    status: 'on', title: 'Report a bug or suggest a feature',
    desktop: C('BugReportDialog.jsx'),
    phone: ['src/mobile/BugReport.jsx', 'src/mobile/settings/Help.jsx'],
    label: 'bugReport.description',
    why: 'Help has only links today. A form with diagnostics attached.',
  },
  outlookHelp: {
    status: 'on', title: 'Outlook IMAP help',
    desktop: C('OutlookImapHelp.jsx'),
    phone: ['src/mobile/OutlookImapHelp.jsx', 'src/mobile/AddAccount.jsx'],
    label: 'help.outlookImap.title',
    why: 'Same sign-in trap on the phone; shown when an Outlook IMAP login fails.',
  },

  // ---- Rokas's calls (2026-12-11): approved false = bring it (todo), true = stays off ----
  contacts: {
    status: 'on', approved: false, title: 'Contacts and people workspace',
    desktop: C('contacts/'),
    phone: ['src/mobile/Contacts.jsx'],
    why: 'Drawer opens it: core\'s people store (engine people.rs), favorites, contacts, senders, VIP, notes. Merge, review, vCard stay desktop.',
  },
  insights: {
    status: 'on', approved: false, title: 'Insights (activity calendar, sender map, timeline)',
    desktop: C('insights/'),
    phone: ['src/mobile/Insights.jsx'],
    why: 'Drawer opens it: core\'s model over the phone\'s headers (engine insights.rs); totals, activity, senders, messages.',
  },
  explorer: {
    status: 'on', approved: false, title: 'Explorer (browse by sender, date, conversation)',
    desktop: C('ExplorerView.jsx'),
    phone: ['src/mobile/Explorer.jsx'],
    why: 'Header switch shows the folder as a tree (date, sender, conversation) from the engine.',
  },
  notes: {
    status: 'on', approved: false, title: 'Notes board',
    desktop: C('notes/'),
    phone: ['src/mobile/NotesBoard.jsx'],
    why: 'Drawer opens the board: one column at a time, open, star, link, Done (engine notes.rs).',
  },
  focus: {
    status: 'on', approved: false, title: 'Focus timer and lock',
    desktop: C('FocusTimerButton.jsx', 'FocusLock.jsx', 'focus/'),
    phone: ['src/mobile/FocusSession.jsx'],
    why: 'Drawer Focus row (Premium to start); lock over the app with the scene; engine keeps the session and holds new-mail notifications (focus.rs).',
  },
  exportMessage: {
    status: 'on', approved: false, title: 'Export message as image, PDF, files, social card',
    desktop: C('export/', 'ViewAttachmentsDownload.jsx'),
    phone: ['src/mobile/ExportMessage.jsx'],
    why: 'Viewer More: Image or HTML, written by the engine, shared via the share sheet. Social card stays on desktop.',
  },
  privacyMode: {
    status: 'on', approved: false, title: 'Privacy mode (mask names for screen sharing)',
    desktop: C('privacy/'),
    phone: ['src/mobile/privacy.jsx'],
    why: 'Drawer switch (Premium to turn on); masks rows, reader header, mail body, sender sheets and chat.',
  },
  timeCapsule: {
    status: 'skip', approved: true, title: 'Time capsule',
    desktop: C('TimeCapsule.jsx'),
    why: 'Browses the vault at a past date; the vault lives on desktop.',
  },
  shortcuts: {
    status: 'on', approved: false, title: 'Keyboard shortcuts',
    desktop: C('ShortcutsModal.jsx'),
    phone: ['src/mobile/ShortcutsSheet.jsx', 'src/mobile/shortcuts.js'],
    why: 'Desktop bindings for an iPad or phone keyboard; ? lists them. Archive and undo have no phone counterpart yet.',
  },
  dateScrubber: {
    status: 'on', approved: false, title: 'Date scrubber on the list',
    desktop: C('email/DateScrubber.jsx'),
    phone: ['src/mobile/DateScrubber.jsx'],
    why: 'A rail on the list trailing edge from the engine month counts; Up and Down step a month on iPad.',
  },
  viewBuilder: {
    status: 'on', approved: false, title: 'View builder panel and keyword hovercards',
    desktop: C('email/ViewBuilderPanel.jsx', 'email/KeywordHovercard.jsx'),
    phone: ['src/mobile/ViewBuilder.jsx'],
    why: 'Viewer More opens a sheet of the words and sender; long press a word for its card.',
  },
  hideViewMail: {
    status: 'on', approved: false, title: 'Hide view mail from the list',
    desktop: C('HideViewMailButton.jsx'),
    phone: ['src/mobile/HideViewMailSheet.jsx'],
    why: 'From the drawer Views heading; one pick for every folder, the engine leaves it out of the folder lists.',
  },
  folderLayout: {
    status: 'on', approved: false, title: 'Folder tabs, sidebar customize, resizer',
    desktop: C('FolderTabs.jsx', 'sidebar/SidebarCustomize.jsx', 'sidebar/FolderSectionResizer.jsx'),
    phone: ['src/mobile/FolderTabs.jsx', 'src/mobile/drawer/DrawerCustomize.jsx'],
    why: 'Tabs chip row above the list, Pinned only drawer with More folders (desktop sidebarFolders), Customize hides drawer shortcuts (sidebarHidden). No resizer: the drawer has one list.',
  },
  originalSource: {
    status: 'skip', approved: true, title: 'Original message source and full view',
    desktop: C('email/OriginalEmailModal.jsx', 'email/FullViewEmailModal.jsx'),
    why: 'Raw source is a debugging tool; the phone viewer is already full screen.',
  },
  mailArrival: {
    status: 'on', approved: false, title: 'Mail arrival celebration',
    desktop: C('MailArrivalCelebration.jsx'),
    phone: ['src/mobile/MailArrival.jsx'],
    why: 'Shown after the tour and after a new account, with the desktop pictures and styles.',
  },
  lifecycleNudges: {
    status: 'on', approved: false, title: 'Premium nudges pinned in the list',
    desktop: C('LifecycleMessageView.jsx', 'LifecyclePinnedRows.jsx', 'PremiumOffer.jsx', 'NoteChrome.jsx', 'BackupUpsellModal.jsx'),
    phone: ['src/mobile/LifecycleNotes.jsx'],
    why: 'Engine decides (core lifecycle rules, phone facts); pinned on INBOX and All Inboxes; the note opens the store paywall, never a web price.',
  },
  dailyTips: {
    status: 'on', title: 'Daily tips and onboarding lessons',
    shippingPhone: ['src/ui/mail/MobileLearning.jsx'],
    desktop: C('tips/TipMessageView.jsx', 'tips/ArchiveVaultTip.jsx', 'tips/SettingTip.jsx', 'tips/TipPreview.jsx', 'tips/MiniWorkspace.jsx', 'tips/TipArt.jsx', 'tips/TipsQuiz.jsx', 'tips/TipScenes.jsx', 'tips/LessonLeaveDialog.jsx', 'tips/LessonStopDialog.jsx', 'tips/LessonExplainer.jsx', 'tips/LessonSamples.jsx', 'tips/KeepSample.jsx', 'tips/GroupsSample.jsx', 'tips/SafetySample.jsx', 'tips/NetworkSample.jsx', 'tips/sampleRows.jsx', 'LifecycleListRows.jsx', 'LifecycleRowActions.jsx'),
    why: 'The shared phone app offers three interactive lessons and daily tips. Desktop retains its setup quiz.',
  },
  signatureImages: {
    status: 'on', approved: false, title: 'Signature image scale dialog',
    desktop: C('ImageScaleDialog.jsx'),
    phone: ['src/mobile/SignaturePictures.jsx'],
    why: 'Pictures under the signature in Settings > Accounts (slider instead of corner handles); the 3x offer as a sheet; compose sends the HTML in the signature block (engine Fields::html).',
  },
  graphImap: {
    status: 'on', approved: false, title: 'Outlook Graph to IMAP switch banner',
    desktop: C('GraphImapBanner.jsx'),
    phone: ['src/mobile/GraphImapBanner.jsx'],
    why: 'Phone Microsoft accounts start on Graph; the banner switches them to IMAP in place (mobile.accounts.switchTransport).',
  },
  onboardingPrompts: {
    status: 'on', approved: false, title: 'Onboarding resume prompt',
    desktop: C('onboarding/OnboardingResumePrompt.jsx'),
    phone: ['src/mobile/onboarding/TourPrompts.jsx'],
    why: 'A skipped tour is offered again. Desktop dropped its refresh prompt, so the phone has none.',
  },

  // ---- cannot exist on the phone ----
  vaultAndBackup: {
    status: 'platform', title: 'Vault, backup, restore, migrations, bulk vault jobs',
    desktop: C('BackupToast.jsx', 'BulkSaveProgress.jsx', 'BulkOperationsModal.jsx', 'BulkOperationProgress.jsx',
      'BulkPendingOperationBanner.jsx', 'RestoreModal.jsx', 'RestoreTray.jsx', 'ChangeServerModal.jsx', 'MigrationToast.jsx',
      'FormatMigrationProgress.jsx', 'MboxUploadProgress.jsx', 'JobProgressChips.jsx', 'PendingActionsReminder.jsx', 'VaultAlertBanner.jsx',
      'email/MessageStateIcon.jsx', 'email/stateLegend.jsx', 'email/CustodyPutBack.jsx', 'sidebar/DownloadProgress.jsx', 'abd/', 'ShareUnlockModal.jsx',
      'scheduled/ScheduledFolderModal.jsx', 'onboarding/StorageStep.jsx'),
    why: 'Backups and vault jobs live on desktop. The phone keeps a window of recent mail and the messages archived on it (mobile.archive.*, from the shared list and reader); it has no Put back on server.',
  },
  mailImport: {
    status: 'platform', title: 'Import from Outlook (PST, OST, OLM) or Thunderbird',
    desktop: C('MailImportProgress.jsx'),
    why: 'Available on desktop: it reads Outlook files and Thunderbird profiles on the computer into the vault, which the phone does not keep.',
  },
  searchIndexJobs: {
    status: 'platform', title: 'Desktop search index and view reindex notices',
    desktop: C('SearchIndexProgress.jsx', 'SearchIndexReindexPrompt.jsx', 'ViewsReindexNotice.jsx'),
    why: 'The phone engine indexes its own window; Settings > Storage shows it.',
  },
  keychainAndPortable: {
    status: 'platform', title: 'macOS keychain and portable drive',
    desktop: C('KeychainToast.jsx', 'KeychainUnlockCard.jsx', 'StartupKeychainScreen.jsx',
      'PortableIndicators.jsx', 'PortableUnlockCard.jsx'),
    why: 'Desktop OS integration; the phone uses its own secure store.',
  },
  desktopShell: {
    status: 'platform', title: 'Desktop windows, updates and error boundaries',
    desktop: C('WindowCaption.jsx', 'ComposeWindow.jsx', 'OriginalMessageWindow.jsx', 'UpdateModal.jsx',
      'UpdateInstallFailedPrompt.jsx', 'AppErrorBoundary.jsx', 'ChunkErrorBoundary.jsx', 'SpellcheckHelpDialog.jsx',
      'transfer/ExportModal.jsx', 'transfer/ImportModal.jsx'),
    why: 'Desktop windows, Sparkle updates, Linux spellcheck, settings files. The App Store updates the phone.',
  },
  blitz: {
    status: 'platform', title: 'Blitz GPU renderer',
    desktop: C('src/features/blitz/'),
    why: 'Desktop GPU text renderer; the phone uses the system WebView.',
  },
});

/** The desktop files this manifest must cover: settings and shared ui primitives have their own guards. */
export const desktopFiles = (files) => files
  .filter((f) => !/^src\/components\/(settings|ui)\//.test(f) && !/__tests__/.test(f))
  .sort();

/** `undecided`: desktop files no feature names. `unknown`: exact names that match no file. */
export function coverageGaps(files, features = FEATURES) {
  const entries = Object.values(features).flatMap((f) => f.desktop);
  const prefixes = entries.filter((e) => e.endsWith('/'));
  const exact = new Set(entries.filter((e) => !e.endsWith('/')));
  const undecided = files.filter((f) => !exact.has(f) && !prefixes.some((p) => f.startsWith(p)));
  const unknown = [...exact].filter((e) => !files.includes(e));
  return { undecided, unknown };
}

/** `[id, feature]` pairs with that status. */
export const featuresBy = (status, features = FEATURES) => Object.entries(features).filter(([, f]) => f.status === status);
