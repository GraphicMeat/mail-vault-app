# Rows

From `docs/B-reader-compose.md` section 3, and Templates from `docs/C-settings-rest.md`. 9 done, 10 part, 0 no (before this round: 6, 12, 1).

| Row | State | What is missing and why |
|---|---|---|
| Compose shell | part | Preparing, failed with Retry, size by mouse and keys, remembered size, way in and out. No window of its own and no detach: the base has one window. `composeOpenMode: window` opens it inside the app. Motion not measured against today's. |
| Dock of several drafts | part | Many at once, minimize, restore, close asks, grip, retry of a clean-up. Not shared with today's other bubbles (sign-in codes, settings): the corner belongs to this screen only. |
| Recipients | done | |
| Contacts picker / autocomplete | done | Account pictures: initials only. |
| Rich text editor | part | The bar, links with a card (open, edit, remove, remove with its text), shortcuts, undo, `insert` at the caret or the end, every format through `packages/editorpage`, tried in Chromium. Not run in the Mac's web view with this screen; on Linux there is no web view, so a body can't be typed there. |
| Slash menu | done | Same list, search and emoji as today, in the page. Tried in Chromium. |
| Images in body | done | Paste and drop in the page, pictures dropped by the Mac go to the caret; saved and sent as `cid:`. ("Scale down?" and resize handles are only in today's signature editor.) |
| Signatures | done | Here: one for each address, swapped with From, HTML kept. Its editor belongs to `settings`. |
| Templates (menu) | done | |
| Quoted original pane | part | Side by side, split by mouse, keys and presets, hide, dark, too narrow, its folder, More with date, id and reply address, folds away. No window of its own (the base has one window); sender insights are the reader's; one mail, not its whole conversation. |
| Attachments | part | Pick, drop, remove, size warning, "forgot attachment", a look at pictures and PDFs as today, with zoom; Send and Keep wait for a file that is still read. No overlay while files hang over the window: the base doesn't say so. |
| Drafts autosave | done | Port of the revision protocol, recovery after a restart, discard, the last words saved when the program quits. |
| Send / undo send | part | Undo, outbox, retry, restart. An unknown outcome is read back from the daemon (its copy, its index, the Message-ID on the server) before anyone is told; only a person sends again. Run with the real daemon. The mail that was answered or passed on is marked once the answer has left (`Say.Answered`); not when the program was started anew in between, nor for an answer sent later by the daemon. |
| Send later / follow-up | part | Delay, date and time, zones, reminder, editing, the Scheduled folder, opened by `Say.ScheduledMail`. Doesn't know whether the background helper can be turned on. |
| Spellcheck | part | On and off in the page. Today's help dialog is for Linux without dictionaries; the page runs only in the Mac's web view, which has its own. |
| AI writing | done | |
| Encryption / signing | done | The certificates themselves are in `settings`. |
| Bug report, mailto | part | `mailto:` fills the window, also pasted into To. Links from the system don't arrive: the base has no event. The bug report is `start`'s. |
| Templates page | part | Add, change, remove, fill-in fields. The text is one field per line, as `controls` has no field of several lines: no selection over lines, and a fill-in goes to the end of the line, not the caret. |
