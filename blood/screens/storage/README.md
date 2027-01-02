# Storage and backup

Seven pages of Settings (`storage`, `data-usage`, `backup`, `portable`, `migration`, `time-capsule`), the lines over the window about the vault, the drive and the store, and the corner cards of their long jobs. State of each row: `ROWS.md`.

## What it offers

- `backup` while `desk.advanced` is off: today's short page, automatic backup, "Back up all accounts now" and where the mail is stored. It has no scroll and no room of its own: the settings give both. With it on the four tabs.
- Each other page fills the place it gets, scrolls itself and keeps 28 points around its cards: put neither a scroll nor room around it.
- `frame.Spot.Page { id }` for the pages above, `Spot.Banner`, and its own dialogs and toasts (`storage:...`).
- `State.open(page, desk)`: a page was opened, or opened again. Or send `Say.Settings { page, spot }` to this screen too. Without either a page reads itself when the pointer first comes over it.
  Spots of `backup`: `config`, `schedule`, `schedule:<account>`, `abd`, `restore`. Spots of `time-capsule`: see `open_caps`.
- `Say.Backup { account }` and `Say.Restore { account }`.
- `State.take_shell()`: what only the app's own shell may do, with `shell_there: true` set by the program that does it. The list stands under "Shell".
- Until then `shell.blood` asks the daemon where it can answer alone, as the shell does while the backup folder doesn't open:
  `backup_status` (server against vault), `abd_summarize`, `records_call` (the daemon says that the folder is away), `cleanup_run_now`. `open_file` is `desk.open_file`, or `desk.reveal` for a folder that ends in `.app`, and today's numbers of Data usage come from `policy.accounts`.
  `abd_start` and `records_start` are refused here, as by the shell without its folder. What needs the folder's bookmark, the vault's place in `app.db` or the daemon's restart isn't sent: `vault_*`, `backup_*_location`, `backup_migrate_legacy_path`, and the numbers of a week, month and year.

## Shell

Every ask of `State.take_shell()` with its command, its params and its answer, as today's Tauri shell has them (`src-tauri/src` of mail-vault-app). Set `shell_there` to true only in a program that answers all of them. `ShellAsk { tag, command, params }`: `params` is the JSON object named below; the answer goes back as `Heard.Answer` of that tag, `.Ok(JSON text)`, or `.Err` with the shell's own sentence. Give an error that says "the daemon didn't answer in time" as unknown (`Late`, `Lost`), not as the daemon's no: the screen then reads the state again and repeats nothing.

Two shapes used more than once:

- **Location**: `{displayPath: str, platform: str, status: "ready"|"needs_reauth"|"unavailable"|"invalid"|"not_configured"|"unknown", lastValidatedAt?: ms, lastError?: str}` (`external_location.rs:24`).
- **Vault**: `{status: "default"|"ready"|"missing"|"wrong_folder", displayPath: str, isCustom: bool, lastError?: str}` (`vault.rs:47`).

The backup folder and the vault each have a slot of their own (`external-backup`, `vault`) in the app's database: a path, and on macOS a security-scoped bookmark. "Open the backup folder" below means: resolve that bookmark and start its access. The path found goes to the daemon as `mirrorRoot`; the screen never sends it, and what it sends under that name is dropped.

| Command | Params | Answer | What the shell does |
|---|---|---|---|
| `vault_inspect_folder` | `{path}` | `{kind: "our_vault"\|"other_vault"\|"unmarked_mail"\|"empty"\|"occupied", vaultId?: str, writable: bool, emailCount: int}` | Looks at a folder just picked, with the picker's own access. Changes nothing. |
| `vault_adopt` | `{path}` | Vault | Holds back the daemon's restart, daemon `vault_close {}` (300 s), daemon `vault_adopt {path}` (600 s), saves the bookmark, stops the daemon so that it starts on the new folder. Any error: daemon `vault_reopen {}` (60 s), then the error. |
| `vault_move_to` | `{path}` | `{moveId, filesCopied: int, bytesCopied: int, displayPath, sourceRemoved: bool}` | As above, but daemon `vault_move_to {path}` (up to 6 hours; it copies and compares). Then the bookmark is saved and resolved. Only if that says `ready`: daemon `vault_move_finalize {moveId, commit: true}` (120 s), which removes the old copy, and the daemon is stopped. Otherwise `commit: false`, the old bookmark goes back, `vault_reopen`, error. A failed finalize after a good move is no error: `sourceRemoved: false`. |
| `vault_move_to_default` | `{}` | as `vault_move_to` | The same way back: the bookmark is cleared, and the status must say `default`. |
| `vault_reset` | `{}` | Vault | Clears the bookmark and restarts the daemon. Moves no mail. |
| `backup_get_external_location` | `{}` | Location, `unknown` when one is saved, else `not_configured` | Reads the slot without opening the folder. |
| `backup_validate_external_location` | `{}` | Location | Opens the folder, writes and removes `.mailvault-access-test`, lets go. A folder that can't be opened is an answer, not an error. |
| `backup_save_external_location` | `{path}` | Location, `ready` or `needs_reauth` | Refuses a folder inside the vault or around it, then saves the bookmark. |
| `backup_clear_external_location` | `{}` | `null` | Empties the slot. Deletes no file. |
| `backup_migrate_legacy_path` | `{legacyPath}` | Location | Path of an old version without a bookmark: on macOS `needs_reauth`, elsewhere saved. With a bookmark already there it only validates. |
| `backup_status` | `{accountId, accountJson, backupPath: null}` | the daemon's: `{folders: [{path, name, server_count, app_count, external_count, app_have, external_have, children, …}], total_server, total_local, total_app, total_external, total_app_have, total_external_have, exact, archive, unique, external_available, …}` | Opens the backup folder, daemon `backup_status {accountId, accountJson, externalStatus, externalError, mirrorRoot}` (600 s), lets go. `accountJson` holds the sign-in: never log it. |
| `cleanup_run_now` | `{}` | `{started: bool, running?: bool}` | Opens the backup folder, daemon `cleanup.run_now {mirrorRoot?}` (30 s). Holds it until `cleanup-run` says `state: "done"`. No folder: the same call without it, and mail that needs a copy there stays. |
| `abd_summarize` | `{params: {accountId, previewId, mode, folders, dates, dateChoice, yearBounds, deleteMode}}` | the daemon's summary | `mode` `archive_backup_delete` only; without a folder `mirrorRoot: null`. Daemon `abd.summarize` (600 s), lets go. |
| `abd_start` | `{params: {… as above, timing, confirmed: true}}` | `{jobId}` | Without the folder `E_ABD_NO_BACKUP_DRIVE: …` and no call. Daemon `abd.start` (30 s). Holds the folder, by account, until `abd-progress` says `finished: true`, or paused with reason `drive_unavailable`. |
| `abd_attach` | `{accountId}` | `{attached: bool}` | Gives a job that runs or waits its folder again: daemon `abd.attach_mirror {accountId, mirrorRoot}` (30 s). No folder: `{attached: false}`. |
| `records_call` | `{method, params: {accountId, email, …}}` | the daemon's | `method` only `backup.records.get`, `.change`, `.log` or `.expired`. Opens the folder, calls with `mirrorRoot` (600 s), lets go. May carry a recovery code or password: never log it. |
| `records_start` | `{params: {accountId, email, jobId, work: {kind, …}}, folder: str\|null}` | `{jobId}` | `folder`: picked for an export whose file is `work.dest`. Opens both, daemon `backup.records.start` (30 s). Holds both until `records-progress` with that `jobId` says `finished: true`. |
| `open_file` | `{path}` | `null` | Shows a folder or file with the system. On macOS with the slot's access, and a folder ending in `.app` is shown inside its parent. |
| `get_transfer_stats` | `{}` (or `{accountId}`) | `{accounts: {<account id>: {days: {"YYYY-MM-DD": {down, up}}, today, week, month, year: {down, up}}}}` in bytes | Adds up the counters kept by the app and by the daemon. |

Rules that hold for all that keep a folder open: park the hold **before** the daemon is called (the last event can come before the answer), take it back if the call failed or started nothing, let go exactly once. When the connection to the daemon is new or events were missed, holds of `abd`, `cleanup` and records are let go; `abd` is attached again by this screen.

Events the shell itself sends: `vault-status` (Vault) after each adopt, move, reset, a failed move too. From the daemon, for this screen: `vault-move-progress` `{phase: "copying"|"verifying"|"cleaning"|"done", copied, total, currentDir}`.

Without an ask from here, but the shell's work all the same: **scheduled backups and "Back up now"** run in the daemon and wait for the folder. The shell reads `backup.schedule.status {}` (`pendingAccess`, `accessIncarnation`), answers `backup.attach_access {attempt, slotStamp, resolution}` and lets go only when `backup.access_status` says `safeRelease` for that attempt (`backup_native_access.rs`). Without this part no mail reaches the backup folder. Files picked for a ZIP, MBOX or portable copy need the same holding while the daemon reads or writes them.

## When the connection goes

A call whose answer got lost, came too late or couldn't be read is shown as "Unknown: ..." (`unsure`, `failed`), never as failed or done. After that the state is read again, and nothing that removes, uploads or starts is sent a second time by the same press. One exception: an import from Outlook or Thunderbird can be started again after an unknown start, as the daemon refuses a second one beside the first. Each such step is tested with the connection gone before, during and after the call (`dropped(0..2)`).

A run that another window or an earlier start of the app began is shown with its progress and keeps a second one from starting: moving the vault, migration, restore, archive & delete, import, conversion, cleanup, portable copy. Where the daemon can't be asked whether such a run still goes, 90 seconds without a word from it set the page free, and the end is said to be unknown.

## Wanted differences from today

Found in today's app:
- "Remove emails" goes to the daemon's `remove_migrated_emails` alone, which stops the run itself (a stop from here first would end its record of the copies). Asked by both questions, on the page and in the card. A daemon older than that call refuses it: the question stays, and "Keep emails" still works.
- After a lost answer to it the question stays with "Unknown: ...". Pressed again the daemon removes only what its record still names.
- Today a migration is forgotten on screen even if stopping it failed. Here it stays until the daemon says so.
- Continuing an interrupted migration sends the accounts' real sign-ins; today only the address, and it ends in Settings.
- The card of an interrupted migration counts its folders (today "0 of 0").

On purpose:
- After an import that was cut short or whose accounts weren't entered, the message doesn't say "nothing in your vault was changed": that would be untrue.
- Import and export buttons are dull while one of them runs, and after an unknown start of a restore the question has to be put again: it uploads to a server.
- A restore that the daemon no longer knows is said to have ended unknown, not to run on.
- After an unknown start of archive & delete, or an unknown removal, the ticks and typed words must be given again.
- A rate-limited migration stays on its progress page. Pause is shown once the daemon confirmed it, not after three seconds.
- Time Capsule: a mail that can't be opened is said in its column; attachments are saved through the save dialog. Its web page runs no script and never asks a server for a picture (today it does, if pictures are allowed); pictures kept in the mail are shown.
- Lists that today load credentials at the start ask for them when needed and don't keep them.
- One message instead of the system's alert; it reads everything anew where today the window reloads, though its words still say "reloads".

Each one the checker sees stands in `wanted.txt` and `left-out.txt` with its reason. Texts that only today's browser demo says are put into a copy of the words for the checker by `demo-words.mjs`.

## Reads

Calls beyond `packages/client/names.py`'s list that change nothing, by their place in `src-daemon/src`:
`abd.status` handlers/abd.rs:141; `abd.preview` :138 (starts a count, writes nothing); `cleanup.rules.get` handlers/cleanup.rs:28, `cleanup.preview` :29, `cleanup.status` :31; `custody_status` handlers/custody.rs:163; `get_migration_state` handlers/migration.rs:172, `count_migration_folders` :188, `get_folder_mappings` :201 (both ask the mail servers); `imap_check_mailbox_status` handlers/imap.rs:549 (asks the server); `count_local_folder` handlers/restore.rs:99; `maildir_read_light` handlers/vault_files.rs:163, `maildir_storage_stats` :336, `maildir_orphan_stats` :353; `mail_import_discover` handlers/mail_import.rs:38, `mail_import_scan` :39, `mail_import_status` :69; `mbox_probe` handlers/mbox.rs:123, `mbox_upload_status` :148; `policy.accounts` handlers/policy.rs:40; `portable.status` handlers/portable.rs:121, `portable.estimate` :124; `search_index_status` handlers/search_index.rs:21; `storage_format_get` handlers/storage_format.rs:49, `storage_format_retired` :58; `vault_get_status` handlers/vault.rs:74; `vault_gap_count` handlers/backup.rs:647; `snapshot.list` server.rs:761, `snapshot.load` :762.

Harmless names that aren't:
- **`deleted.list` removes what has been in the bin too long before it lists** (handlers/deleted.rs:1652).
- `credentials.get` (handlers/credentials.rs:39) may put up the keychain's question.
- `maildir_read` and `maildir_read_attachment` (handlers/vault_files.rs:140, :217): the second may fetch from the server.
- `backup.schedule.get` and `backup.uncopied` weren't followed to their end.

## Wanted from the base

- Something that carries out `take_shell()`, and a topic for the shell's event `vault-status`.
- `packages/looks/fonts.py`: drop the digits' pairs from GPOS in the `*-tab.ttf` faces. Their kerning still pulls "1" and its neighbours 1 to 3 points together; without the pairs all 37 such lines here become alike (tried on a copy).
- `packages/mailpage`: the page of a mail for any screen, `pub fn maker_page() -> str` with the order the reader gives it. Time Capsule and the cleanup of People each make a plainer one.
- `packages/checker`: names for the faces 23 to 28 in `lines` and `weight` (`joined.mjs` does it here). After joining a ground and its border it looks up what lies below by the old index, and today's reader loses the space where a line breaks; `joined.mjs` puts both right too.
- One `scroll into view` for all pages: settings and this package have their own.
- The height of the dock in the corner, shared: compose, settings and this package place theirs each alone.
- Say "read everything again", for after an import: `AccountsChanged`, `FoldersChanged` and `Refresh` are sent now, and the program must read accounts and settings for them.
- `Order.WriteFile` tells no outcome; the file is read back to know. `PickFiles` takes no start folder and no title.
- The program tells the daemon what the person is doing (`backup.context`), or idle backups don't know.
- `controls.field` with a hint in its own color; letter spacing; bold and slanted words in a line; dialogs on the cards' ground with their sign at 18 and buttons at the right, and two lines in a button; a second turning mark.
- A text for an unknown outcome: "Unknown" is borrowed from `settings.cleanup.unknown`.

The settings screen must not draw the Time Capsule's account pills and its Settings button: they are here.

## Not checked

The web page of a mail from the past (no web view in tests or in the checker), the small job dragged by hand, a real daemon, real accounts, a drive, macOS and Windows, screen readers, other languages than English, and how it runs with a very large vault. The pages and the four tabs of Backup were looked at in the whole program in a window on Linux with made-up answers; running jobs, dialogs and a narrow window only by tests and the checker.

## Checking

    blood test screens/storage
    TODAY_PORT=5207 TODAY_OUT=/tmp/storage/today node checker/today-scenes.mjs screens/storage/scenes.mjs
    node screens/storage/demo-words.mjs /tmp/storage/words
    blood build checkstorage.main -o /tmp/storage/app
    /tmp/storage/app screens/storage /tmp/storage light "" "" /tmp/storage/words
    node screens/storage/joined.mjs screens/storage/today/light.json a.json; node screens/storage/joined.mjs /tmp/storage/ours.json b.json
    node checker/compare.mjs a.json b.json --wanted screens/storage/wanted.txt
