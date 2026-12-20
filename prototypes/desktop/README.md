# MailVault app preview

## Test the shared app UI

Run the [production build checks and Playwright suites](../../tests/ui/README.md) to create a fresh report. The live comparison now also checks the custom storage folder and the desktop-only backup indicator. The links below refer to the earlier standalone preview.

## Test the redesign

[Interaction results](http://127.0.0.1:5197/Checks.html) · [Download the CSV](http://127.0.0.1:5197/Checks.csv)

[Compare the 35 original mobile exceptions](http://127.0.0.1:5197/Mobile.html) · [Try the eight new settings](http://127.0.0.1:5197/Mobile.html?show=latest) · [All 13 additions](http://127.0.0.1:5197/Mobile.html?show=mobile)

Of the original 35 desktop settings missing from mobile, 13 are now interactive on iPhone, iPad and both Duo layouts. Five expose capabilities supported by the mobile engine or an alternate build. Eight are proposals for review. The comparison explains the remaining 22 desktop entries individually. You can change the simulated operating system in the device bar while keeping the same layout.

### Try the latest eight

- **Default email app** (S37). Open Mail preferences → Behavior. Choose MailVault and test the sample email link. In the Android preview compare Just once and Always, then clear the default. These choices only affect sample links in this demo.
- **Daily tips, Lessons and Start the lessons again** (S62, S136, S137). Enable Daily tips in Behavior. Open a tip in the inbox or [start onboarding](http://127.0.0.1:5197/App/mobile.html?onboarding=1&profile=empty&device=iphone). Practice changing preview lines, assigning a swipe and archiving selected messages from a sample thread. Restart in Help & Support to reset progress and enable tips. Your saved preview and swipe settings stay in place.
- **Recognize text in images** (S114). In Storage → Search index, enable attachment indexing and image recognition on the Premium profile. Search Offline for `marigold` to find Harbour House’s room card. Open `room-card.png` and turn on the scan icon to select the printed words. That preview control is independent of indexing. Disable image recognition in Search index and repeat the search. The browser uses prepared text from that sample image to simulate Apple Vision or Android text recognition.
- **Mailboxes searched at once** (S116). Choose 1–5 in Search index on Premium. Search for `warmer` in All Inboxes and compare the number of batches. Free uses one mailbox at a time.
- **Download mode** (S117). Compare offline results and storage counts across On Demand, Keep Recent, Index Only and Hoarder. Index Only retains searchable text without full messages.
- **Danger Zone** (S123). Clear offline mail, then use Download now to restore local copies. Removing accounts is a separate confirmation. It affects the sample profile across mobile layouts. Use Test center to reset the profile. Both actions preserve the mock server’s mail.

### Try the earlier additions

- [Import from computer](http://127.0.0.1:5197/App/mobile.html?device=iphone&profile=free&settings=accounts&section=devices&label=mobile.import.entry) uses the sample scanner. Choose Scan code, Use sample password and Import accounts. The Free profile starts with one account. A repeat import shows duplicates. Choose **Setup code with settings** to apply Compact list spacing and six months of offline mail for the two sample accounts. The demo limits settings transfer to those two preferences. The camera, transfer and passwords are simulated.
- [Offline mail](http://127.0.0.1:5197/App/mobile.html?device=fold-open&settings=storage&label=settings.storage.keepWindow) starts with 30 days downloaded. Turn off background downloads, select All mail for Prime Cut Studio, then use Download now. Check its message count and compare another account. The Premium sample supports All mail and attachment indexing. Shrinking a window affects only the local copy.
- [Search index](http://127.0.0.1:5197/App/mobile.html?device=iphone&settings=storage&section=search-index&label=settings.searchIndex.bodies) changes [Offline search](http://127.0.0.1:5197/App/mobile.html?device=iphone&panel=search&source=local&thread=none). Try `warmer` in message bodies and `cobblestone` inside the fictional Harbour House directions.txt file. Compare both searches with indexing on and off, then try Rebuild index. The mock projects results from sample mail and text attachments. Storage sizes and job progress are estimates. Native file extraction, scheduling and real transfers require device testing.

The browser checks use disposable demo profiles. Open a result to see the action and what was verified. Simulated results involve a mock service, account, or system event. Unavailable controls are listed separately, with a shortcut to the desktop version. Your manual ratings stay separate.

[Start with the six blockers](http://127.0.0.1:5197/App/mobile.html?device=desktop&test=checks) · [Settings index](http://127.0.0.1:5197/App/mobile.html?device=desktop&test=settings) · [Foldable in landscape](http://127.0.0.1:5197/App/mobile.html?device=fold-open&rotate=landscape&test=home)

1. Select a row in **Review checklist** and read the expected result. Open the demo, try the action, then return using **Test center** or **Alt + Shift + T**. On a Mac use Option for Alt.
2. Choose **Pass** or **Issue**. Choose the same result again to clear it. **Next** opens the next pending item in that category. The first six cover selection scope, changed filters, deletion, keyboard movement, saved tag searches and the dark reader on the updated app code.
3. Switch devices to repeat a test. **Rotate** and **Inset** let you check landscape and camera clearance. The four mobile layouts share one mobile mailbox per profile. Desktop has its own. Selecting another profile preserves the current profile’s data.
4. **Export results for all devices** downloads a CSV with the 33 review cases, 69 feature groups and 202 indexed settings. The last six review cases cover the light inbox, Duo navigation, thread actions, search sheets, calendar and sound. Manual results are separate from automated smoke tests. Results stay in this browser on this origin and survive profile resets.

## Open the packaged demo

[Open MailVault](http://127.0.0.1:5197/App/) · [All demos](http://127.0.0.1:5197/App/mobile.html?device=desktop) · [Appearance](http://127.0.0.1:5197/App/?settings=appearance&section=window) · [Screenshot guide](http://127.0.0.1:5197/)

The package contains the browser app, a guide with 100 screenshots and a local Python 3 launcher. After extracting it on macOS, double-click `Start.command` or run `python3 preview.py` from the extracted directory. The launcher serves only this folder on the loopback interface. Use Control-C to stop it. If port 5197 is already in use, the launcher accepts `--port 5196`. The screenshot guide also opens offline from `index.html`. The app uses JavaScript modules and needs the local server.

## Try it on different screens

Select **Test center → All devices** in the sidebar. Switch between desktop, iPad, iPhone, Duo folded and Duo open. Use **Rotate** to turn a device. Choose a task in the menu to try search, selection, a conversation, Contacts, Notes to Self, Insights or Settings. The device bar stays outside the letter and the settings window. The guide keeps the three earlier design studies under **Earlier designs**.

- [Light inbox in Stone](http://127.0.0.1:5197/App/?theme=light&palette=stone&panel=search) — Every light palette has white message rows. The selected row keeps its highlight. Try collapsing the sidebar or switching to iPad to check the icons and badges.
- [Duo open](http://127.0.0.1:5197/App/mobile.html?device=fold-open&rotate=landscape&theme=dark&thread=launch) — Open folders from the top left. The diagonal arrows on the right expand the reader and restore the list. The pencil opens Compose. While reading, use the three grouped buttons to delete, move or reply. Switch to [Duo folded](http://127.0.0.1:5197/App/mobile.html?device=fold-closed&theme=light&thread=launch) for a single pane. The arrow now returns to the list.
- [Two accounts](http://127.0.0.1:5197/App/mobile.html?device=fold-open&rotate=landscape&profile=media&thread=mixed) — Choose Move and Select all. Deselect the Prime Cut Studio message to see destinations for the two Studio Accounts messages. Try Undo. If the Rich email profile has older sample data, reset that profile to see the new third message.
- [Search and tags](http://127.0.0.1:5197/App/?panel=search) — Open **Recent searches** to filter, reuse or remove a query. Choose **Tags**, select Proofs and apply. Remove a chip to broaden the results. Open the funnel for the [date range calendar](http://127.0.0.1:5197/App/?panel=search&picker=date). Both dates are included.
- [New mail sound](http://127.0.0.1:5197/App/?settings=mail-preferences&section=notifications) — Choose a chime and press **Preview sound**. The five browser tones are synthesized approximations. Try [Sample delivery](http://127.0.0.1:5197/App/?test=alerts) with quiet hours, alerts disabled and simulated permission denied. Each delivery creates an email with an attachment in the selected demo inbox even if the notification is silent.
- [Select by date](http://127.0.0.1:5197/App/?panel=dates) — Choose the checkmark above the list, then **By date**. Select one or more years, a recent period or an inclusive range. Use the same start and end for a single day. Review the count and choose whether to add to an existing selection or replace it. The selection applies to loaded emails matching the current list and filters. A reply shown only as context stays unselected.
- [Dark reader](http://127.0.0.1:5197/App/?theme=dark&thread=launch) — Standard dark palettes use charcoal and off-white for reading. Explicit custom colors and sender-designed content can retain their own styling.

## What changed in the desktop design

The current workspace puts account navigation, storage location, filtering and view controls together above the mail. A second ambiguity arises when the inbox shows a conversation that also contains messages in Sent. A mailbox action and a thread action can affect different messages.

- **Sidebar** keeps accounts, groups, folders, shortcuts and saved views together. The gear opens Settings. The ellipsis opens the sidebar actions sheet. The profile starts with compact navigation and a folder tree. You can change both.
- **Message list** keeps selection, search and filters at the top. Open the sliders for a sheet with a live result count. Escape backs out without applying the draft. Remove active filters directly above the results. The footer opens a legend with the message date range and the meanings of server, vault and backup markers.
- **Reader** separates individual message actions from thread controls. Reply, Forward and the ellipsis on a message act on that email. The upper ellipsis contains conversation layout and whole-thread tools. The list shows a partial selection and an exact fraction when the selection covers part of a conversation.
- **Settings** keeps the app’s actual searchable pages and previews. Advanced settings start enabled so all 18 destinations are discoverable. Switch them off for the six regular destinations. The diagonal arrows expand Settings inside the same browser window. The desktop reader opens a separate in-page preview. Minimize to compare changes against the inbox.

## Try a mixed selection

1. Open the Rack & Rind conversation. Its three messages include two in Inbox and one in Sent.
2. Choose **Select** above the subject. Check Ana Brandt and Rowan Marsh. The reader shows two selected, and the list shows **2/3**.
3. Choose **Delete from server**. With confirmation enabled, the sheet lists the two targets, their source folders and the Inbox message that will stay. Cancel to leave them intact or confirm to try Undo.
4. To choose every message across folders, use the whole-thread option in the reader. Selecting a collapsed row in Inbox acts on its Inbox members. The control above the list selects messages shown in that mailbox or result set.

## Settings and layouts

| Page | Try |
| --- | --- |
| [Colors](http://127.0.0.1:5197/App/?settings=appearance&section=colors) | Themes, palettes, custom colors and icon choices |
| [Text](http://127.0.0.1:5197/App/?settings=appearance&section=text) | Bundled fonts and scaling |
| [Window](http://127.0.0.1:5197/App/?settings=appearance&section=window) | Email or Chat, side-by-side or stacked reading, folder navigation |
| [Sidebar](http://127.0.0.1:5197/App/?settings=appearance&section=sidebar) | Account list or switcher, folder layouts, shortcuts, density, counts, groups and backup status |
| [Message list](http://127.0.0.1:5197/App/?settings=appearance&section=message-list) | Comfortable or compact spacing, preview lines, row layout and account marks |
| [Reading](http://127.0.0.1:5197/App/?settings=appearance&section=reading) | Conversation behavior, ordering and reading preferences |
| [Date & time](http://127.0.0.1:5197/App/?settings=appearance&section=date-time) | Date and time formatting |
| [Quick actions](http://127.0.0.1:5197/App/?settings=appearance&section=quick-actions) | Row, selection and reader actions, styles, colors and per-view choices |

Mail preferences includes keyboard shortcuts, trackpad swipes, deletion behavior and notifications. Accounts includes groups. Views manages saved searches and layouts. The screenshot guide links to the remaining advanced pages, including storage, backup, privacy and diagnostics.

## Scope of the simulation

This build runs the desktop React components, settings stores, mail workflow handlers and browser demo backend from this checkout. Only the prototype build applies the new layout. No production source files are modified.

The **Studio** profile starts with five sample accounts. **Regular** opens with six settings destinations and empty search history. On mobile, Regular uses one-tap deletion for reversible operations. The Studio profile keeps confirmation enabled. Deleting every copy always asks. **Upgraded** runs the settings migration. Free, expired, device limit, no accounts, undo send and rich mail each have their own sandbox. Only use fictional information.

| Check | What to try |
| --- | --- |
| [Filtered selection](http://127.0.0.1:5197/App/?panel=filters) | With attachments → select the first row. The count is 1/3. Only Ana is targeted. Compare Select shown, Delete, Backspace, Cancel, Escape and Undo. |
| [Partially loaded](http://127.0.0.1:5197/App/?panel=dates&loaded=36) | Pick a year, then load the rest. Compare selected and available totals. |
| [View membership](http://127.0.0.1:5197/App/?panel=search) | Pick Proofs and save it as a view. Reload, open it and confirm the same two emails. |
| [Clock](http://127.0.0.1:5197/App/?test=schedule) | Choose Reject, advance to a scheduled delivery, then open Scheduled and retry. The browser timer only runs with the preview open. A retry adds one local Sent copy. |
| [Recovery](http://127.0.0.1:5197/App/?test=archive) | Choose Verification mismatch. After two verified copies, review only those. Four originals stay on the sample server. |
| [Account setup](http://127.0.0.1:5197/App/?profile=empty&test=setup) | Try a cancelled sign-in, expired credentials and reconnect. Adding a fixture repopulates the empty profile. |
| [Media](http://127.0.0.1:5197/App/?test=files) | Inspect source, blocked images, different accounts, locked and unlocked message states. |
| [Network](http://127.0.0.1:5197/App/?settings=network-activity) | Use the preview selector to compare sample, error and empty states. |
| [Service examples](http://127.0.0.1:5197/App/?test=simulations) | Test the outbox, offline selection, transfer, AI, notifications, file actions, disk failures and OS behavior with sample responses. |

**Simulation limits** — The browser uses app components and local state. Mailbox data can persist for up to seven days when IndexedDB is available. The circular arrow resets this profile. Temporary job examples can reset on navigation. Auto Tags use local keyword matching. Billing, providers, key metadata, transfers, hardware and disk examples are fictional. Test-center controls and instructions are in English. The app’s translated interface can be changed under Language. The existing email frame can log a blocked inline script in Chromium dark mode. Its content security policy is unchanged and the tested messages remain readable.

Native validation is still required for device permissions, GPU rendering, touch and gesture behavior on hardware, real delivery, external providers, purchases, background execution, signing and encryption, account sync, recovery from real files, notifications and OS windows. The test center links phone users to desktop controls when the mobile index excludes a setting. A passing page-load test means that the settings page rendered. It does not certify every nested option.

## Run from the repository

With the repository dependencies installed, run these from the project root.

```sh
node node_modules/vite/bin/vite.js --config prototypes/desktop/vite.config.mjs
node prototypes/desktop/check-backend.mjs
node prototypes/desktop/check-settings.mjs
node prototypes/desktop/check-views.mjs
node node_modules/vite/bin/vite.js build --config prototypes/desktop/vite.config.mjs
```

The development URL is `http://127.0.0.1:5199/`. The standalone build is in `prototypes/desktop/dist/`. The screenshot guide and launcher belong to the separate package, with the build under `App/` and captures under `Screenshots/`. The build-time substitutions in the prototype target this checkout’s component structure and should be rechecked after production markup changes.

With Playwright and Chromium available, run these checks against the development server.

```sh
node prototypes/desktop/check-demo.mjs --devices --search
node prototypes/desktop/check-duo.mjs
node prototypes/desktop/check-sounds.mjs
```

To repeat the full interaction audit, run the packaged demo locally. From the project root, run `node prototypes/desktop/qa/run.mjs /path/to/preview` with the directory that contains `App/`. This runs all four browser suites against port 5197 and writes `Checks.html`, `Checks.csv` and `Mobile.html` in that directory. The report generator rejects duplicate or missing device and item pairs. Each result describes the specific workflow exercised. Coverage of a feature group does not imply every combination of settings or failure conditions was tested.

Optionally set `URL` to another local MailVault preview with a trailing slash and `PLAYWRIGHT_MODULE` to the installed Playwright module. This worktree uses a preview-only source overlay for the phone UI from `65ff37343` on top of `95353a85d`. The built package is self-contained.
