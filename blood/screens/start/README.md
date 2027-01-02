# screens/start

First start, adding an account, changing its server, the keychain and portable locks, the banners, the billing
page, and the dialogs for bug report, update, share, upsell and billing trouble. Fills `.Over`, `.Banner`,
`.Page { id: "billing" }` and two panels; writes `desk.premium`. See `ROWS.md`.

Others reach it with `Say.AddAccount`, `Say.ChangeServer`, `Say.BugReport`, `Say.Premium { feature }`.

## Wanted differences, and why
`wanted.txt` has each one the checker sees. Besides:
- The modals and cards are in `.Over`, not `.Fatal`: `.Fatal` lies over the layers' dialogs.
- Nothing behind a dialog is blurred: Blood has no blur of what lies under.
- A lost or late answer to adding or changing an account is looked up (`accounts.list`), never sent again.
- A lost answer to a server change reads as "could not be saved", though it may have been.
- The alias of a login that is no address is sent once after the add; a lost answer there is not reported.

## Reads
`accounts.list`, `credentials.get`, `premium.status`, `keychain.status`, `portable.status`, `net.probe`,
`daemon.heartbeat`, `daemon.status`, `backup.schedule.get`, `vault.get_status`, `count_local_folder`, `oauth2_google_clients`, `resolve_email_settings`,
`imap_test_connection`, `dns_mail_health`, `app.release_notes`, `app.release_commits`.

## Wanted from the base
- Something that carries out `State.take_shell() -> Vec<ShellAsk>`, answers with `Heard.Answer { tag, .. }` and sets
  `State.shell_there`: moving, adopting and resetting the vault, the backup folder, GitHub's star.
- A list of new versions of this app, for `State.offer_update` and `State.update_loading(percent)`.
- Daemon methods for the website: prices, sign-in code and its check, devices, checkout, portal. None exists.
- The secret field: show its letters, and a hint while it is empty.
- `looks`: one-width letters, space between letters, dashed edges. Fonts with flags and CJK.

## Pictures
`pictures/` has the files `want()` asks for; they must lie in `assets/pictures` under the same names.

## Not checked
- No picture was seen: none is read on Linux. Its place is as large as today's.
- No real sign-in, purchase, keychain, drive, upload or daemon. No screen reader, no walk of the whole focus order.
- `--calls` was not compared: the sample draws states and makes no calls.
- Seen in the whole window on Linux, in light: the tour, welcome, resume card, provider list, custom form, bug report, billing.
