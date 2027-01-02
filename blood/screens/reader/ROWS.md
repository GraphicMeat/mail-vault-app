# Rows

HTML mail (`docs/B-reader-compose.md` 1): 13 done, 5 part, 1 no. Reader (section 2, without what belongs to `people`): 9 done, 8 part. Chat (`docs/A-mail-screens.md` 4): 4 done.
What a page does was tried in Chromium; nothing here has run in the Mac's web view.

## HTML mail

| Row | State | What is missing and why |
|---|---|---|
| 1 Policy, nonce, no navigation | done | |
| 2 Nothing from outside before it is allowed | done | An unscanned mail, or a scan that failed, loads nothing. |
| 3 Trackers taken out, verdict kept on the rows | done | |
| 4 Base look | done | `packages/mailpage`. |
| 5 Repairs of the HTML | done | `packages/mailpage`. |
| 6 Dark mail, switch for one mail | done | |
| 7 Folding of quotes and signatures | done | |
| 8 Height from the page | done | A wide mail pans in its page. While text is being selected past the edge the pane goes on, and the page is told how far. |
| 9 Rule for a pressed link | done | |
| 10 Marks of flagged links | part | They come from the daemon's `body.scan`. The address under the pointer is shown only if WebKit does it. |
| 11 Own right-click menu | part | Open, save and copy a picture, copy a link, copy, select all. A picture opens in the reader's own look, not in Preview. |
| 12 Gestures on pictures | part | Double click looks, the menu saves. Dragging a picture out is left to WebKit: `desk.drag_out` takes a file on disk; the picture is not yet put into `desk.passing` for it. |
| 13 Selection, copy, reply quotes it | part | Also in the plain text of a chat bubble, which has a page. Copying formatted text is WebKit's, not checked. |
| 14 Marks of a search | done | In a chat bubble too. |
| 15 Private mode never shows unmasked | done | Fails closed, tried in Chromium. Masks the names of the open mails and those of the address book (`desk.names`, `desk.veil`). |
| 16 Installed Google fonts | no | No screen can read the font folder. |
| 17 A picture of a mail | done | In a page out of sight, for the export. |
| 18 Keys pressed inside a mail | part | They stay in the web view until Escape; decided by `packages/webview`, not checked on a Mac. |
| 19 Marking as read after a delay | done | As `Say.Do`.  |

## Reader

| Row | State | What is missing and why |
|---|---|---|
| Reader pane | done | Nothing chosen, loading, failed with Retry, gone, locked, plain, source (the whole of it, in a page that loads nothing). The three mails under the open one are read ahead. A light crosses the line over a mail when it is kept elsewhere from now on; today's line also has a button that puts an only copy back on the server, and there is no deed for that. |
| HTML body | part | See above. |
| Action bar | done | Every action, its quick row, the sheet at the right, narrow widths, keys. Delete and its question are the list's. |
| Header and sender | part | The logo of a sender (BIMI) is asked for and drawn through `desk.picture`, with its place kept where that can't make one (always on Linux); not seen on a Mac yet. Today's reader shows no Gravatar. |
| Warnings: sender, answers, links, trackers, sender check | done | |
| Conversation | part | Timeline, compact, split, ticking with "Outside this thread", countdown, both orders, the sheet of its options. Cards are drawn when near, but not pooled: at most 40 mails are held. |
| Chat bubbles | done | See below. |
| Whole mail, open in a window | part | Over the reader: the base has one window. |
| Attachments | part | Look, open, save, save all, show in folder, failures and retry. A download goes to Downloads, under a free name. "Open With..." lists the programs of the system, where today opens a dialog for one. A row is dragged out; the file is put on disk first, so the first drag of a big one may come too late, as today. None of it seen on a Mac. Small pictures as the logo above. |
| Attachment preview | part | Pictures with zoom and steps. A PDF has WebKit's own viewer, not today's tools. No text recognition. |
| Bar for content from outside | done | |
| PGP and S/MIME | done | |
| Tags, custom fields, move, insights, view builder | done | The builder is `find`'s, its hole is here. |
| Quick replies | done | By rules. Those of the AI are `people`'s. |
| Export | part | Picture and HTML, several mails, masked, without files, look before, an existing file is never overwritten. "Social" makes the mail a card to post: look, size, grounds, MailVault's sign, width, padding, corners, shadow, frame, "To" left out, masked until the person says otherwise. Not in it: a picture of the program's window, a dark mail, sender's details, links, folded quotes, single words picked by a click, "Show sender", a ground or sign of the person's own. Without Premium three samples of made-up mail, which can be opened and saved. An opened one lies in the cache folder of the app, which the system empties, as today. No window of its own. |
| MailVault's own notes in the reader | part | The four notes, opened from the list, with the drawings and the offer. Prices are those the settings hold (`premiumPricing`); no order asks the website for new ones, and before any are known they are the base prices in euro. The plan goes to billing as `billingPlanChoice`. Not the daily lessons: what is due comes from `lifecycle.sync` and `lifecycle.deliver_tip`. |
| A mail beside Insights and Notes | done | The whole mail in `Spot.Beside`; `people` fills `desk.beside`. |

AI, sign-in codes and unsubscribe are `people`'s: here is only the way there.

## Chat

| Row | State | What is missing and why |
|---|---|---|
| Three steps | done | |
| People | done | |
| Topics | done | |
| Bubbles | done | The newest 30 mails of a talk, and 30 more whenever one comes near the oldest. Colors as today's (`chat_view.blood`); Blood has no Custom palette. |
