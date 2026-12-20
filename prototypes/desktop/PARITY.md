# MailVault feature and settings comparison

> This is the before-fix audit. [Open the current demo checklist](http://127.0.0.1:5197/App/mobile.html?device=desktop&test=checks) or see [the testing guide](README.md) for what changed. The evidence and CSV status columns below describe the earlier build.

**Recommendation — resolve the six blockers before implementation.** Four concern which messages can be opened or changed. The other two concern saved-view membership and compatibility with the current app. The remaining checks are grouped by risk and by what can be tested in a browser.

## Basis and limits

The comparison uses local main at `65ff37343`, the packaged redesign based on `95353a85d`, and the compiled stock browser workspace from main. The browser runs used fictional mail in isolated Chromium contexts. Native behavior was checked in source. No installed app, personal mail, live account, protected key material or external service was exercised. The stock browser version shares simulator limitations with the prototype. An error in that simulator is not evidence that the native app has the same defect.

The direct desktop build has 18 Advanced destinations, 6 Regular destinations and 24 page IDs. Storage groups Data Usage, Privacy & security groups four pages, Diagnostics groups two, and Language is reached through Mail preferences. The app starts a fresh profile in Regular and the prototype starts in Advanced. Search returned all 202 indexed labels in both builds. A first pass found 158 labels in the content pane outside tab lists in each. The same 44 were outside that test, including tabs, secondary forms, platform controls, conditional rows and real omissions. A label match does not establish that a change persists or a service runs.

The 69 groups come from `src/mobile/featureParity.js` in main. These are an inventory of desktop component families. They are not a certification of the current native phone. The 202-row index comes from `src/components/settings/settingsManifest.js`. It covers search labels and is not a count of every possible control state. Phone policy in that manifest lists 126 supported labels, 15 engine gaps and 61 exclusions. The native React Aria shell uses its own build gates and shared navigation, so verify effective behavior against that build.

## What to preserve

Keep the three primary list actions, the sheets with live counts, neutral dark reading, single-message and thread actions, date selection within shown mail, tags, recent searches and the searchable settings pages. Preserve the existing custom action catalog, standard versus Advanced choice, per-view overrides, account scope, sidebar and folder variants. A hidden default or a relocated command does not by itself mean the feature was removed.

## Findings and acceptance checks

### F01 · A filtered thread can target the wrong emails

**Blocker** · Verified in prototype

All Inboxes → With attachments → Select messages → Rack & Rind selects 2/3. Select 9 shown targets 1/3 of the same conversation. Row review includes Nell, whose email has no attachment. Unread showed the same mismatch with a read reply.

- [ ] Define one eligible message set per active list. Row, date, range, swipe and bulk actions must use it. Keep Select whole thread separate and show exactly which folders it includes.

Evidence in `prototypes/desktop/list.mjs:82–99,138–149`, `src/components/EmailList.jsx:465–469`, `src/ui/workspace/MailGrid.jsx:333–367`.

### F02 · Messages stay selected outside a filter

**Blocker** · Verified in prototype

Select 218 shown, then apply Starred. The list shows 16 emails and the action bar still targets 218 in 188 conversations. The bar does not identify which are hidden.

- [ ] On every scope change either restrict the selection or show the exact off-list count and offer Keep only visible before acting. Recheck account, view and folder changes.

Evidence in `prototypes/desktop/ListTools.jsx:66–79,298–311`, `src/components/SelectionActionBar.jsx:362`.

### F03 · Delete depends on the input method

**Blocker** · Shared shortcut and new review

Select Ana and Rowan. The button reviews both and names the one left in Inbox. With confirmation enabled, Delete and # move both to Trash immediately and show Undo. Swipe has its own short prompt. The shortcut path also exists in the app source.

- [ ] Route keyboard, swipe, row menu, message and bulk buttons through the same policy. Honor reversible-action preferences. Always confirm irreversible deletion, announce targets and focus Cancel. Verify Undo by account and folder.

Evidence in `src/hooks/app/useAppShortcuts.js:78–95`, `src/hooks/useKeyboardShortcuts.js:82–128`, `src/ui/workspace/MailGrid.jsx:422–459`, `src/components/DeleteConfirmModal.jsx:22–36,75–82`, `prototypes/desktop/Sheet.jsx:14–27`.

### F04 · Keyboard navigation can leave the result set

**Blocker** · Verified in prototype

With attachments active, J opens Brine & Board. With Starred active, K from Northline Rail opens unstarred Sunday lunch at ours. The filter remains visible while shortcuts traverse the original mail.

- [ ] Use the displayed order and IDs for navigation, selection anchors and the after-delete target. Test J/K, custom bindings, unread, tags, search, Explorer and saved views.

Evidence in `src/hooks/app/useAppShortcuts.js:29–46`, `prototypes/desktop/ListTools.jsx:66–79`.

### F05 · A saved tag search expands to the inbox

**Blocker** · Demo data limitation

Proofs returns 2 emails. Save view → Proofs view opens 228. The browser evaluator checks Inbox, accounts, read/star flags and plain text. It omits tags, fields, attachments, date and folder rules. Invoices → Senders → Select messages yields no selection because membership is missing.

- [ ] Require the same message IDs, scope and count before and after saving, after reload and for Select all. Disable unsupported predicates in the demo or supply faithful sample responses. Verify the native evaluator separately.

Evidence in `src/components/SaveSearchAsView.jsx:19–36`, `src/demo/aria/collections.js:4–11,36–45,103–109`, `src/stores/viewStore.js:418–453,674`.

### F06 · The reader patch does not apply to current main

**Blocker** · Source comparison

The prototype expects the previous palette lookup. Main added liveColors and neutralText. The desktop-reader transform rejects the new expression. A source comparison found one incompatible target among 21 patched files.

- [ ] Base the implementation on the current reader. Preserve the neutral dark body, custom palettes and sender formatting. Check HTML, plain text, links, reload and light/dark switches, then build each target.

Evidence in `prototypes/desktop/reader.mjs:16–28`, `src/utils/mailChrome.js:20–44`, `src/utils/darkReaderInject.js:30–32`.

### F07 · Cancel and Escape have different effects

**High** · Verified in prototype

Enter thread selection with items already checked in the list. Cancel clears previous choices within that thread. Escape can leave the reader in selection mode with 0 of 3 selected.

- [ ] Keep an entry snapshot or make live editing explicit. Back, Escape, Done and Cancel should produce predictable list and reader counts. Preserve unrelated selections.

Evidence in `prototypes/desktop/Reader.jsx:117–174`, `prototypes/desktop/reader.mjs:100–109`.

### F08 · Whole thread and current folder are ambiguous

**High** · Source comparison

The reader offers export and archive under the full conversation count. Export receives the full sorted thread. Archiving applies eligibility rules. The review only names up to five targets and shows what remains for a single thread.

- [ ] Label the scope beside each action. Show breakdowns for Inbox, Sent, vault-only and skipped copies. Test a mixed ten-message thread and selections spanning conversations and accounts.

Evidence in `prototypes/desktop/Reader.jsx:58–99,196–228`, `prototypes/desktop/reader.mjs:82–92`, `src/components/email/ThreadView.jsx:913–925`.

### F09 · Loaded, shown and mailbox totals are conflated

**High** · Source comparison

The prototype can set all three counts to the displayed length. Date selection correctly uses loaded filtered messages. The native phone loads mail in pages. Select by date is a list tool and grouped modes use other paths.

- [ ] Retain total versus loaded context and name the date scope. Test a partially loaded year, an empty range, inclusive endpoints, multi-year add/replace, duplicates and middle-of-load changes. Decide how grouped views offer date selection.

Evidence in `prototypes/desktop/list.mjs:95–109,138–151`, `prototypes/desktop/DateSelection.jsx:43–103`, `src/components/EmailList.jsx:628–636`, `src/preview/workspace.js:28–41`.

### F10 · Two filter surfaces disagree

**High** · Verified in prototype

After Proofs, applying With attachments in Filters and view shows “1 emails” and “Found 2 results” together. The search funnel changes criteria live, so Escape keeps a change. The list sheet holds a draft until Apply.

- [ ] Name the search total and filtered total, fix singular copy and use consistent commit or cancel rules. Verify counts after clearing either layer and saving a view.

Evidence in `src/components/SearchBar.jsx:322–328,493–497,626`, `prototypes/desktop/ListTools.jsx:282–311`, `prototypes/desktop/list.mjs:95–99`.

### F11 · Hide from inbox lost scope controls

**High** · Source comparison

The app offers pause with remembered picks, counts and availability per view, select/clear all, account impact and inheritance. The sheet keeps scoped picks and inheritance but omits important feedback and bulk shortcuts. Its first change after reset can start empty.

- [ ] Restore pause/resume, select/clear all, named account and folder scopes, inherited values, counts and unavailable states in the sheet. Test linked views and overrides after reset.

Evidence in `src/components/HideViewMailButton.jsx:16–28,99–146,185–210`, `prototypes/desktop/ListTools.jsx:224–244,309–311,383–417`.

### F12 · Views can fail on direct open

**High** · Verified in prototype

Opening ?settings=views from the guide produces “Settings could not open” with React error 311. Enter through Appearance → Views and the list opens. The cause needs confirmation. Reordering behavior changes when the list goes above one item.

- [ ] Test a cold open, a warm switch and transitions between zero, one and several views. Keep unsaved changes safe on navigation.

Evidence in `src/ui/workspace/Lists.jsx:162–183`, `src/components/settings/ViewsSettings.jsx:14–43`, `prototypes/desktop/guide.html`.

### F13 · Three indexed controls have no usable destination

**High** · Source and browser

The browser hides Keep running in the background and Unfinished server actions. Storage omits Message format after the format requests fail. All three still appear in search.

- [ ] Provide preview states for background startup, pending jobs and retry. Show format conversion, progress, pause/resume, retained files and cleanup. Link search to those states or explain availability inline.

Evidence in `src/components/settings/DaemonSettings.jsx:81–88`, `src/components/settings/StorageFormatSettings.jsx:48–77`, `src/components/settings/StorageSettings.jsx:242`, `src/components/settings/settingsManifest.js:295–296`.

### F14 · Encryption and Network Activity open in error states

**High** · Verified in prototype

Key listing fails and Network Activity cannot load its list. The local simulator rejects pgp.list_keys and net.activity, net.summary, net.geo and net.retention. Existing security preferences and the tracker tab are separate.

- [ ] Use fictional key metadata, sample connections, maps and retention states. Include loading, permission, error, empty and retry states. Verify protected actions only in the native test environment.

Evidence in `src/services/transport.js:146–172`, `src/demo/backend.js:819–828,1453,2261–2263`, `src/components/settings/NetworkActivity.jsx`.

### F15 · Fields and Auto Tags need working examples

**High** · Source and browser

The Fields list is empty and its write operations lack handlers. Auto Tags cannot list rules. Three manual tags do work. Sender suggestions, folder candidates and view keywords are empty or unavailable in the simulator.

- [ ] Show create/edit/reorder/copy and assign for fields, preview/backfill/undo for Auto Tags, and populated and empty suggestions. Verify field, tag and folder filters survive saving.

Evidence in `src/stores/fieldStore.js:39–125`, `src/stores/autoTagStore.js:19–83`, `src/demo/aria/collections.js:68–77,103–109`, `prototypes/desktop/collections.js:355–391`.

### F16 · Several background workflows cannot be reviewed

**High** · Demo data limitation

Snooze, follow-up and bulk status queries fail. Unsubscribe history, subscriptions and the deleted bin return empty. Search index status is unavailable and rebuild has no effect. Two sample scheduled messages do not fire on a timer.

- [ ] Add examples of due, missed, dismissed, failed, retried and completed work. Test restoring deleted mail, undo send, scheduled edits, time zone suggestions, and status after reopening.

Evidence in `src/stores/snoozeStore.js:14`, `src/stores/followUpStore.js:8–62`, `src/demo/backend.js:1124–1131,2304–2310`, `prototypes/desktop/scheduled.js:48–83`.

### F17 · Frames show desktop-only settings and actions

**High** · Source and browser

The device frame changes screen size and navigation while compiling ARIA_PHONE=false. Backup shows a full configuration screen. The native phone build shows notices for Backup, Migration, Cleanup, Time Capsule and, when routed, Portable. Storage and mail preferences differ too.

- [ ] Review a phone build with its real feature flags and fake engine responses. Check desktop notices, account transfer, storage, notifications, logs, default-app and compose actions, settings search and phone-specific availability.

Evidence in `prototypes/desktop/vite.config.mjs:54`, `vite.mobile.config.js:89–131`, `src/components/SettingsPage.jsx:205–208`, `src/components/settings/BehaviorSettings.jsx:143–155`, `src/components/settings/StorageSettings.jsx:242–243,306,395,757`.

### F18 · Mobile defaults, search and actions need their own tests

**High** · Source comparison

The native phone defaults confirmation off. The desktop demo defaults it on. Mobile uses its own preference whitelist, local search and batched actions with skipped IDs. The browser history persists, which does not establish native history retention.

- [ ] Agree the per-platform defaults. Check search history after restart, local-only results, paging, retry, offline and mixed account actions. Keep the special rule for deleting every copy. Verify touch, Back, swipe and rotation on hardware.

Evidence in `src-mobile-engine/src/settings.rs:124`, `src/stores/settingsStore.js:607–610`, `src/preview/storage.js:40–56,92–96`, `src/preview/workspace.js:28–41,82–139`.

### F19 · Current main contains newer reader and menu behavior

**High** · Revision difference

Main adds phone menu sheets while keeping radial wheels and anchored pickers distinct. It also updates 44-point action targets, refresh feedback, account marks, sender logos, UTF-8 source, inline images and Sent merging for unified phone inboxes.

- [ ] Recheck each behavior on a phone, tablet and folded/open device, with and without a camera inset. Test non-English source, inline attachments, disabled images and Sent replies from a second account.

Evidence in `src/ui/aria/panels.jsx:38–43,92–99`, `src/ui/workspace/MailGrid.jsx:197–201`, `src/preview/transport.js:34–65,328–332`, `src/stores/slices/messageListSlice.js:647–654`.

### F20 · Detached windows are simulated or fail

**High** · Source and browser

Reader → Open raises an unsupported open_email_window error. Settings replaces Detach with maximize. Floating compose is constrained to one page. System menu, external mail links and cross-window focus are outside that demo.

- [ ] Add clear browser fallbacks for Open and Detach. In native builds test detached and inline settings, reader, drafts, compose and export. Verify zoom, privacy sync, dirty-state warnings, close and reopen.

Evidence in `src/hooks/useDetachedSettings.js:91–103`, `src/App.jsx:262,835,980`, `src/demo/backend.js:2263`, `prototypes/desktop/vite.config.mjs:19–26`.

### F21 · The demo profile changes first-run behavior

**Review** · Source and browser

An unmodified new profile starts with 6 Regular destinations. The prototype starts with 18 Advanced, a tree, compact sidebar, hidden progress, backup marks and links, different selection actions, newest-first order and an automatically opened sample. Existing installations can retain other preferences.

- [ ] Compare a fresh Regular profile, a migrated profile, a heavily customized one and a reset. Preserve layout, density, account marks, shortcuts, action order, footer visibility and per-view overrides without changing defaults silently.

Evidence in `prototypes/desktop/profile.js:58–110`, `prototypes/desktop/Desktop.jsx:17–39`, `src/stores/settingsStore.js:600–610`.

### F22 · Some search guidance is harder to discover

**Review** · Source comparison

The old first-use hint and worked example flow change to syntax starters and a sheet. Popular filters are gated on a nonempty draft. Tags and recent history are now easy to reach, but indexed suggestions return no records.

- [ ] Test the first search, empty history, popular-filter period and count, recent reuse, clearing, keyboard editing and multi-term queries. Surface saved filters without requiring a typed term.

Evidence in `src/components/SearchBar.jsx:375–426,557–610`, `prototypes/desktop/search.mjs:34–84`, `src/demo/backend.js:1127`.

### F23 · Neutral dark mode needs matching settings copy

**Review** · Source comparison

The reader deliberately uses neutral stock colors while the viewer description still promises palette-following behavior. Custom colors, sender formatting and the light message option need their own checks.

- [ ] Retain neutral ink for ordinary dark mail. Explain stock and custom behavior and test forced light, contrast, sender HTML, quotes, signatures, labels, links, plain text, chat and split layout.

Evidence in `src/components/settings/views/ColorSchemeView.jsx:55`, `src/i18n/locales/en.json:2697`, `prototypes/desktop/reader.css:8–34`.

### F24 · New controls need localization and accessible review

**Review** · Source comparison

Several sheet titles, dates, selection counts and action names are fixed English. The new review loses the app’s explicit description and Cancel-first focus. Five targets are shown before a remainder count.

- [ ] Use translated strings, plural rules and configured dates. Test long labels, large text, focus restoration, screen reader target counts, keyboard dismissal, reduced motion and destructive-action focus.

Evidence in `prototypes/desktop/DateSelection.jsx:1–27,77–123`, `prototypes/desktop/Reader.jsx:57–100`, `prototypes/desktop/Sheet.jsx:14–33`, `src/components/DeleteConfirmModal.jsx:75–82`.

### F25 · Setup, onboarding and entitlement states need separate fixtures

**Native** · Native or service dependent

Five fictional accounts have Premium pre-enabled. The onboarding route exists. There is no realistic empty profile, keychain denial, reconnect, OAuth handoff, free cap, expired plan, purchase, device limit or transfer handshake.

- [ ] Walk through no account, first account, provider differences, OAuth cancel, expired credentials, free/Premium/lapsed, restore purchase and QR transfer. Test direct and store-distributed builds separately.

Evidence in `src/App.jsx:608–711`, `src/demo/runtime.js:8–39`, `src/demo/billingApi.js:11–24`, `src/demo/backend.js:2266–2303`.

### F26 · Archive, recover, migrate and restore need failure states

**Native** · Native or service dependent

The browser simulates file paths, backup jobs, imports and snapshot manifests. Backup export can produce sample JSON. Archive-and-delete jobs, real drive handling, disk limits, unavailable copies and restore verification cannot be established here.

- [ ] Use expendable test data for native jobs. Verify limits, path permissions, unavailable drives, partial jobs, interruption, resume, duplicate imports, storage conversion and checked copies before any server deletion.

Evidence in `src/demo/backend.js:1439–1452,1626–1666,1990–2057,2190–2246`, `src/components/settings/BackupRestore.jsx:375–427`, `src/demo/tauri-dialog.js:3–20`.

### F27 · Real delivery and system integration still need validation

**Native** · Native or service dependent

Sending is local. Background schedules, remote AI, badges, push, OS previews, OCR, file dialogs, updates, tray and dock behavior cannot be validated by matching settings screens.

- [ ] Exercise offline queue and failed sends, signature and alias behavior, notifications and quiet hours, external file sharing, printing and background refresh. Use a test provider and a test mailbox with no personal mail.

Evidence in `src/demo/backend.js:1096–1127,1189–1202,1689,2259–2268`, `src/hooks/app/useNativeBridges.js:9–88`, `src/preview/compose.js:12–31,74–94`.

## Coverage before handoff

- [ ] Compare message IDs across tag search, saved views, filtered selection and keyboard steps. Test with mixed Inbox/Sent, hidden, local-only, withheld, duplicate and partially loaded messages.
- [ ] Test dark and light, stock and custom colors, normal and enlarged text, sender grouping, Explorer, timeline, Chat, inline and separate readers, default and custom action sets.
- [ ] Exercise a clean install, a migrated profile, Regular, Advanced, free and Premium, no account, offline and expired account. Change a setting, reopen it, restart and verify its effect and reset.
- [ ] Run desktop operating-system features on supported macOS, Windows and Linux builds, including store-specific exclusions. Exercise phone features with the native engine, touch, keyboards, rotation, fold and unfold.
- [ ] Give every demo-only gap a realistic sample, an explicit unavailable state or a named native test. Record evidence before calling that workflow covered.

## Index files

[69 feature groups](audit/Features.csv) · [202 settings](audit/Settings.csv) · [24 page IDs](audit/Pages.csv)

Filter Settings by **Check context** in the Prototype column to see the 44 labels that need a nested, platform or service check. The Phone and Policy columns describe manifest intent. Confirm native availability against the current shell. Source lines refer to the revision above. The Findings column points to the numbered checks in this document.
