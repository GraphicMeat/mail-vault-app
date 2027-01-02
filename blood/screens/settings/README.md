# settings

Today's Settings window: frame, search, Regular and Advanced, minimise to a bubble, the pages that are
this screen's, and the shortcuts sheet. Pages are data (`look_pages`, `mail_pages`, `quick_page`,
`fields_page`, `notify_page`, `shortcuts`, `accounts`, `account_pages`, `groups_page`, `privacy_pages`,
`network_page`, `daemon_pages`, `help_pages`, `fonts_page`, `palette_page`, `computer`); one renderer draws them (`render`, `bits`) and `act` writes
today's keys. State of each row: `ROWS.md`.

- `signature` runs the page of packages/editorpage in web views (slots 10 and up; the password fields have
  the first three). The markup is typed in a page of its own, and the editor cleans it before it is stored.
- `world` fills the countries of `world_data` into a picture, as Blood's canvas holds 128 triangles.
- `small_picture` makes an account's picture 160 wide. `node gen.mjs <mail-vault-app>` makes `manifest_data`, `fonts_data` and
  `countries_data`.

## What the checker still finds
58 states in `today/`, without one whole state waived (`wanted.txt`: one measure of one state, one reason).
Light and dark: 58 of 58 alike, on Linux and on a Mac.

`--calls` against `today/calls.json`: 58 of 58 alike. `samples/checksettings/texts.mjs` shows that the lines for
`text` and `weight` hide nothing else. The sample also draws states today's reading doesn't have: `own` (the
custom palette), `fonts` and `fontshere` (the two font lists).

## Reads
- Keys: accountGroups, accountGroupList, accountColors, displayNames, signatures, aliases, hiddenAccounts,
  notificationSettings, keyboardShortcuts, bubblesLift and every key in `manifest_data.blood`. Premium:
  `billingProfile.premiumAccess`.
- Daemon: accounts.list/save/remove_local, aliases.*, gravatar, sync.status, smtp.send_email (the alias
  check), imap.ensure_sent_mailbox, tags.list/ensure, fields.*, pgp.*, smime.*, net.*, body.info,
  daemon.status, fonts.list/installed/download/remove, logs.set_verbosity, delete_queue.list/run/cancel, op_journal_read/clear, settings.patch.
- Files: `<data_dir>/logs/daemon.log.<day>`, its last 500 lines, yesterday's when today has none;
  `packages/editorpage/dist/editor.html`, else `assets/editor.html`.

## On a Mac
- Light and dark: 58 of 58 alike. `wanted-mac.txt` holds what differs there alone: the faces of ⌘ and ⇧, and two icons
  at the very edge of the window.
- `today-scenes.mjs --mac` reads all states in four minutes. On a busy machine a state can time out: it then says BAD
  and leaves that state out, and `screens.sh` takes the one of Linux for it. Read those again with `--only`; "Text" needs
  `settings.appearance.advanced` before it. In `daemon`, `help` and `storage` the pointer may or may not still light an
  entry of the side list; the reading kept here has none.

## Wanted from the base
- An order that plays one of the Mac's sounds: until then "Preview sound" says that it couldn't be played.
- An order that looks for an update: until then "Check for updates now" does nothing.
- One place for a Mac's whole lines of text: `controls`, `layers` and a method of `Desk` instead of `whole` in each screen.
- The faces of a downloaded font: they lie in `<data_dir>/fonts`, those of Google as woff2. To draw each name of a list
  in its own face, a screen would have to add faces while the program runs, as the program does for the chosen font.
- `Say.Unsaved { page: str }`, so that a page of another screen can hold the window open.
- An order for the system's color picker, and word that the window has the keyboard again: today asks for the
  default mail app then, here only when the page opens and on "Check again".
- `layers.Dialog` with a ruled head. The shortcuts sheet draws its own, so the dialog has no name for a screen reader.
- The checker: the ring of Blood's keyboard focus, and letter spacing in the widths it measures.
- Assets: `assets/editor.html`; into `assets/pictures`, from today's `src/assets`:
  `mailvault-icon-{teal,red,blue,green,sand,clay,sage,stone}.png` under their own names, and into
  `safety/<de|en|es|fr|it|ja|ko|pt-BR|zh-Hans>/` the files `safety/<language>/{link-safety-modal,
  safety-sender-impersonation,safety-reply-to-modal}-1440.webp` and
  `premium/<language>/premium-tracker-blocking-1440.webp`.

## Not checked
- On a Mac: the answers about the default mail app and the login item, and the system font's faces.
- The paste box of the custom palette is one line: Blood puts blanks for the ends of lines.
- The daemon itself: answers are made up (today's recorded ones, and the tests').
- Typing in the signature's web view. Other palettes and languages, motion timing, screen readers, a Tab walk,
  macOS and Windows.
- Only the signature's bar shows the names of its buttons under the pointer; today's other buttons do too.
