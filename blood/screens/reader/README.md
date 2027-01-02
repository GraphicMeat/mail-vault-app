# reader

The open mail: its page, header, actions, warnings, conversation, chat, files and their look, quick answers, encryption, source, export.

- Draws in `.Main`, `.Beside` (one mail, `desk.beside`), `.Over` (a whole mail, a file, the sheets of actions), `.Panel`, `.Dialog`. Leaves `hole(.ViewBuilder)` between a conversation's heading and its cards.
- Hears `.MailChanged` (shows `desk.mail`), `.RowsChanged`, `.PlaceChanged`, `.SettingsChanged`, `.SearchFor` (marks the words), `.Export { mails }`, `.Page { key, at }` (MailVault's notes: `trial-ending`, `checkout-left`, `plan-ended`, `free-nudge`).
- Says `.Do`, `.Write`, `.CloseMail`, `.ViewFrom`, `.Unsubscribe`, `.Settings { page: "tracking" | "billing" }`, `.Premium { feature: "export" }`. It changes no mail itself; tags are deeds too.
- Slots 400 to 496 are pages of mails, 497 the export, 498 a file that is looked at, 499 the hidden page that makes the others.

A mail's HTML is only ever a string until `packages/mailpage` has made a page of it. That happens in page 499, which may load nothing. A page has no address, its policy runs only our own scripts by nonce, and nothing comes from outside before `body.scan` has answered and the person's settings allow it. Only a click goes anywhere, and never inside the view. In private mode a page stays covered until it says that it is masked. `page/build.mjs <mail-vault-app>` makes `page_text.blood` and `export_text.blood` out of `page/`; the second has MailVault's and Graphic Meat's sign in it. They hold modern-screenshot 4.7.0 and, through mailpage, Dark Reader 4.9, both MIT.

## Tests

- `blood test screens/reader`: 76. Nothing opens a socket.
- `node screens/reader/page/test/page.check.mjs <folder with playwright>`: what the pages do, in Chromium. 40 checks.
- `samples/checkreader` against `today/` with `wanted.txt`: 24 of 24 states alike in light and dark, 0 BAD, and the calls 24 of 24, 0 BAD. All with the differences that `wanted.txt` names: 347, 359 and 682. 162 of them (dark: 158) are the question before deleting, which is the list's: it is left out as a whole (`*`) and so not compared.

## Wanted differences

One by one with reasons in `wanted.txt`. In behavior:

- A file is "saved" only when it was read back. An export never replaces a file: it takes "name (2)".
- A letter whose Message-ID isn't the row's is not shown; the server is asked instead.
- Plain text is drawn at once by Blood and then by a page, so the letters may change a little when that stands.
- In the chat the mails of a talk are read 30 at a time, so an older one counts as read only once the person came near it.
- A note or a sample of an export has only what the computer knows already; neither asks the network.

## Reads

Settings `premiumPricing`, `viewStyle`, `threadReaderLayout`, `threadSortOrder`, `emailViewerTheme`, `holdExternalContent`, `linkSafetyEnabled`, `linkSafetyClickConfirm`, `trackerBlockingEnabled`, `signatureDisplay`, `markAsReadMode`, `markAsReadDelay`, `quickActions`, `emailTemplates`, `keyboardShortcuts`, `shortcutsEnabled`, the date and time formats. Reads and writes `socialExport`, `threadReaderLayout`, `dismissedQuickReplyThreads`, `linkAlerts`, `trackerAlerts`; writes `billingPlanChoice`.

Calls, in `src-daemon/src/handlers`:

| Call | Where |
|---|---|
| `maildir_read_light`, `_batch` (without leave to change anything) | `vault_files.rs:163`, `:186` |
| `maildir_read_raw_source` | `vault_files.rs:204` |
| `maildir_read_attachment`, `maildir_read_attachments` | `vault_files.rs:217`, `:233` |
| `export_attachments`, `cache_attachment` | `vault_files.rs:406`, `:441` |
| `imap_get_email_light` | `imap.rs:654`, `jmap_bridge.rs:673` |
| `body.scan`, `body.verdicts` | `body.rs:72`, `:99` |
| `message.verify_sender` | `message.rs:34` |
| `dkim_key` | `dns.rs:76` |
| `backup_scan_uids` | `backup.rs:642` |
| `tags.list`, `tags.for_messages` | `tags.rs:89`, `:105` |
| `smime.withdrawn`, `smime.trust_issuer` | `smime.rs:49`, `:91` |
| `fields.list`, `fields.values`, `fields.set` | `fields.rs:37`, `:62`, `:82` |
| `bimi_logo` | `unsubscribe.rs:310` |
| `fetch_remote_asset` (pictures of an export) | `export_fetch.rs:16` |

## Wanted from the base

- `assets/subject.ttf` from the 700 cut at weight 650, and a bold without the closer letters. Now every subject is up to 7 points narrower.
- `layers.Dialog`: a size that leaves 32 points at the window's edge; 16 now. `layers.Shadow` to the side.
- `frame`: a deed that puts an only copy back on the server; the computer's region; `Order.WriteFile` with `who` and `tag` and an answer (everything is read back now); windows of their own; the installed fonts.
- `frame.Say.CloseBeside`: Escape in a mail beside Insights does nothing now, as only `people` can close it.
- `privacy.What.Filename` in `desk.veil` should keep a known ending, as today. `State.filed` in `mask.blood` does it here.
- `client`: the delimiter of `Folder` (now guessed), and whether it is only local.
- `packages/checker/checker.blood:244`: the names of the faces 23 to 28. `checkreader` puts them in itself.
- `maillist`: a scene of the question before deleting.

## Not checked

- Anything on a Mac: web views over the window, WebKit's own behavior (Chromium only), a hundred views at once, the page's focus and keys, copying formatted text, PDFs, file dialogs.
- A real daemon, a real server, a real vault.
- Motion is made of the shared parts, not measured against today's.
- The reading order was compared by the order things are drawn in, not with VoiceOver. The bar over a chat bubble is read after the bubble, today before it.
- Small pictures, the sender's logo: `desk.picture` makes none on Linux.
- Opening a mail while another part of the window holds the keyboard.
