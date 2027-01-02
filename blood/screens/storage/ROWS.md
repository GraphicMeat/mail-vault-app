# Inventory rows of this package

`docs/C-settings-rest.md`. `done`: today's look was compared by the checker in the states named in `scenes.mjs`, and what it does is tested against made-up answers.
`part`: says what is missing. Nothing here was run against a real daemon, a real mailbox or the app's own shell.

| Row | State | What is missing, and why |
|---|---|---|
| §2 Storage | part | Everything of the page is there: download mode and window, cache, search index, folder layout (Maildir/JMAP), cleanup rules, deleted emails, erase everything. Today's text in images switch works on macOS only and isn't tried. The bin draws only the rows near the window. A cleanup by hand goes through the shell, for the backup folder; without one the daemon does it with the vault and the server alone. |
| §2 Data usage | part | The day's figures come from the daemon. Week, month and year need the shell (`get_transfer_stats`): the daemon has no call for them, and the page says so. A limit is kept when its field is left, with Enter, or when the page closes. |
| §2 Backup, without Advanced | part | The short page is there: automatic backup, back up all now, where the mail is stored, and the settings' line to Advanced. Compared in five states (plain, own folder, folder gone, without Premium, running), light and dark and as on a Mac. Moving, adopting and resetting the vault are the shell's, as in the next row. |
| §2 Backup, settings | part | Folders are shown by the system. Moving, adopting and resetting the vault, and choosing, testing and forgetting the backup folder, go out as `State.take_shell()` asks, which the program must carry out. |
| §2 Backup, schedule | part | Schedule, modes, coverage, comparison, records and their code and export are there. Without the shell server and vault are compared, not the folder. The records need the folder, so the shell. The card a link points at lights up and is scrolled to the middle. |
| §2 Backup, archive & delete | part | Setup, limits, typed checks, run, pause, panel and pill are there. With the backup folder a start needs the shell (`abd_start`, `abd_attach`); what would be deleted is counted without it. The pill is moved with the pointer or the arrow keys. |
| §2 Backup, import & export | done | ZIP, MBOX with its three ways, Outlook and Thunderbird. The list of sources found on this computer, the accounts of a source and the card of a running export were not compared: today's demo never shows them. |
| §2 Time Capsule | part | List, folders, taking and deleting, schedule, limits. A mail of the past is shown as its web page where there are web views, without pictures from servers and without the reader's bar; otherwise as words. A picture or PDF among the attachments is looked at in the mail's place, on a Mac only, as it needs a web view; without the viewer's zoom, and never seen in a real window yet. The page without Premium was compared, its settings without Premium not. |
| §2 Portable | part | Whole page. Starting a copy on a drive, ejecting and quitting were never tried on a drive. |
| §2 Migration | done | "Remove emails" calls the daemon's `remove_migrated_emails`, which MailVault 2.29.0 doesn't have yet: an older daemon refuses it and the question stays. |
| §3 Restore to server | done | Question, counting, progress, stop, card. Offered by itself when an account with an earlier server comes into sight, and again after each sign-in |
| §3 Restore from backup | done | It is Import Backup, above. |
| §4 Banners: vault, drive, custody | done | |
| §4 Chips: layout change, MBOX upload, import, export/import card | done | The upload chip draws each event; today's waits between two. |
| §4 Trays: migration, restore, archive & delete | done | |
