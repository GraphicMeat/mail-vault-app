# maillist

The list, loading mail for every place, and everything that is done to mail.

## Offers

- `State`, `Msg`, `on`, `hear`, `draw`, `fills`, `settle`, `moving` as in SCREENS.md.
- Hears `Go`, `OpenMail`, `CloseMail`, `Step`, `Do`, `Refresh`, `BulkOperations`, `Rows`, `More`. Says `NothingUnread`, `Unsubscribe`, `Page`. Writes `desk.place`, `rows`, `picked`, `mail`, `more`, `view_state`.
- `layout`: a saved view's own layout, kept in the setting `viewOverrides` as today. `notes`: MailVault's own notes, pinned over the first account's inbox, its group and All Inboxes.
- Without drawing, to move into shared Rust: `jobs`, `deeds`, `answers`, `back` (one job for each deed and its undo), `purge` (the daemon's runs), `load`, `book`, `letters`, `threads`, `senders`, `times`.

What the deeds hold to:

- Every call that changes mail is sent once. A flag or a copy for the vault may be sent again, since twice is the same as once.
- After a lost answer nothing is told as done. Moves, snoozes and deletes are looked up (the folder on the server, the daemon's delete list, the run's number) before anything else happens.
- A delete hides its row at once, a move only when the server has done it. What is refused comes back with the reason.
- The undo is offered when the answer is there, and again when the undo itself fails.

- The save of attachments, the rest of a folder and a bulk run go on in the daemon. When the answer to their start is lost, how they stand is asked, and nothing is started twice.

10,000 mails (`speed_tests.blood`): a draw makes 407 nodes, as with 200 mails, in 0.4 to 0.75 ms in a release build (3.3 ms in a development one), measured on a busy machine. With all 10,000 ticked it takes 0.7 to 1.3 ms. A wheel step takes under 0.1 ms. Making the list anew after a change takes 6.6 ms in a release build; before, 10 to 12 ms on the same busy machine.

## Against today's app

`node samples/checkmaillist/compare.mjs`, parts alike. Before this round there were 18 parts, now 27: the wheel, a row moved aside, the sheet's pages and the empty list came to them.

| | before, without `wanted.txt` | before, with it | now, with it |
|---|---|---|---|
| light | 1 of 18 (1012 differences) | 16 of 18 (9 left) | 27 of 27 (0 left, 9 waived) |
| dark | 1 of 18 (1131) | 7 of 18 (19 left) | 27 of 27 (0 left, 9 waived) |
| calls | | 18 (538 waived) | 26 of 26 (0 left, 72 waived) |

Waived: shadows (Blood's are black and don't go sideways) and one icon that stands 1.26 points further left, since the three words before it are each a little narrower. Of the calls: those another screen or the program makes, each on a line of `wanted.txt`.

`compare.mjs` makes some things alike before it compares, and says at its top which and why. The widest: where today's sheet falls back to the system's face, a text may be 10 % (a short one 6 points) wider or narrower. The folder tabs are left out, as the sidebar's check has them.

Wanted differences: bulk steps and dates are pages of the sheet; the offer to resume stands where the toasts are.

Texts without a key: when nobody knows whether a deed was done, the row has a sign and the toast is `errors.daemonUnavailable`. Better words would be "Not sure yet whether this was done. Checking with the server."

## The dock of kept emails

`keep.blood` (the rules of `src/shared/keep.js` and the store's behaviour) and `keep_view.blood` (`KeepDockView.jsx`). It fills `.Hud` while something is kept. Where it differs from today:

- A press beside a panel that is held open shuts it and goes no further: Blood can't watch a press and let it through.
- Dragging is by the grip only; today a finger also drags a pill (not needed on a Mac).
- The 120 ms fade of hover colors isn't built.
- A panel opened by the keyboard is tested; tabbing out of the dock by a real Tab is not.

## Reads

Two calls that do **not** only read stay refused while only reading: `vault_uid_sets` (`handlers/vault_files.rs:275`) may repair the vault's folder first, and `views.picker_members` (`handlers/views.rs:414`) writes the first views. Without them the signs for the vault and the numbers of the views are missing. `lifecycle.sync`, for the notes, is refused too.

## Wanted from the base

- `client.Folder`: `@std.Json(rename: "_graphFolderId") pub id: Option<str>`. The daemon and today's app call it so; `id` alone never arrives.
- `frame.Desk.searching: bool`, written by `find`. Until then the list reads the `MailSearchProgress` event itself.
- One shared `decode_utf7(value: str) -> str`; five packages have a copy, `utf7.blood` here.
- Pages in the reader for the daily lessons.
- From Blood: a shadow with a color and an offset to the side, a calendar.

## Not checked

- A real daemon, account or trackpad. Only Linux; the keys with Command on macOS weren't pressed.
- What a screen reader says, beyond names and roles being there.
- The whole window was looked at with made-up mail only.
- The reminders, the card of a run and the resume offer have tests, but no picture beside today's.
