# compose

Writing mail: the window, its drafts, sending, the corner with minimized drafts, the Templates page, the Scheduled folder.

- Hears `Say.Write`. Fills `.Hud`, `.Page { id: "templates" }`, its own dialogs and toasts.
- Without drawing: `draft` (saving), `check` (`compose.check`), `outbox` (undo, send, unknown), `later` (`scheduled.*`), `recipients`, `identity`, `html`, `zones`, `clock`.
- An answer that never came is never a reason to send again. Lost, timed out or unreadable: the outcome is read back (`scheduled.list`, `local_index_read`, `imap_find_message_id`). Found means sent; not found or not sure means "May not have sent", with "Check Sent" and a Retry that a person has to press and that looks once more first. After a restart too: a note goes into the store before the mail does.

## Tests

- `blood test screens/compose`: 106. Nothing opens a socket. `safety_tests.blood` loses the connection at every step of sending, undo, a set time and a quit, and plays 200 made-up runs of 14 kinds of steps: never handed over twice, never gone without a word.
- `NODE_PATH=.. node --test screens/compose/editor.check.mjs`: the orders to the page, in Chromium. 6.
- `samples/checkcompose` against `today/` with `wanted.txt`: 30 of 30 states alike, light and dark, 0 BAD; 155 (light) and 153 (dark) single differences that `wanted.txt` explains, 220 and 230 before. Calls: 30 of 30, 0 BAD.
- By hand on Linux, the whole window with the real daemon (debug build), a made-up account and the mock mail servers: see "With the real daemon".

## With the real daemon

Sent with undo; server silent and daemon killed while it sends ("May not have sent", the server asked for the Message-ID, one Retry, one mail); IMAP silent and daemon killed (sent once after it was back); mail accepted and both programs killed before the answer (not sent again, no false alarm); program killed in the undo time, three times (the daemon sent its copy in the next two minutes, once); "Send in 5 min" and a quit before it was due (sent once); Undo (its copy taken back, the window back, and there again after a kill). Nine mails pressed, nine at the server. This run found that a mail sent by the daemon left no copy in Sent while the folders weren't known: now the server is asked first. Drafts saved and cleaned up. Not run with it: replies, forwards, files, editing in the Scheduled folder, Graph and JMAP accounts, and any body text, as Linux has no web view.

## Wanted differences

One by one with reasons in `wanted.txt`. In behavior:

- A press beside an open list only closes it; it doesn't also press what is under it.
- Private mode shows dots; today blurs.
- After a lost answer nothing in that row of the Scheduled folder can be pressed until a new list has come.
- The calendar opens inside the Scheduled folder's dialog, not over it.

## Reads

Settings `composeSize`, `composeContextVisible`, `composeContextSplit`, `signatures`, `emailTemplates`, `sendDelay`, `undoSendEnabled`, `undoSendDelay`, `accountOrder`, `accountGroups`, the date and time formats, `lastComposeIdentity`, `spellcheckEnabled`, `aiSettings`, `daemonAlwaysOn`, `bubblesLift`. `desk.login` for every mail call, `desk.folders` for the Sent folder (also one inside another). Its own store for restarts: `mailvault-compose-blood`. Today's app doesn't know that store: drafts are in the daemon for both, minimized windows are not shared.

Pages use the slots of `frame.Who.Compose`: two for each window (text and original), the last for the look at a file.

## Wanted from the base

- `frame.Heard`: `Hovering { files: u64 }` while files hang over the window.
- `assets/editor.html` in the packed app (`packages/editorpage/dist/editor.html`).
- `controls`: a field of several lines, `text_area(mut v, c, key, name, hint, value, lines, send)`, with its caret readable (Templates page); muted arrows in the number field.
- `layers`: today's small alert (surface ground, muted text, buttons at the right).
- `packages/checker`: names for the `*_TAB` and `MONO` faces (it names only the first ones, so they show as "face 25" and weight 400).
- Windows of their own; `autostart_state`; the link behind `/etc/localtime`; random ids; account pictures.

## Not checked

- Anything on a Mac: web views over the window, the page's focus, file dialogs, drops.
- Real providers, Graph, JMAP, OAuth.
- Zone rules after 2037. Motion against today's.
- Cancel while `compose.send` is on its way is not offered, as today.
