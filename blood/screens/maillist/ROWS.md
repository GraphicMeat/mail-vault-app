# Rows of docs/A-mail-screens.md, section 2, and Tags of section 3

`done`: does what today's does. `part`: what is missing stands behind it. `no`: isn't there.

| Row | State | Missing, and why |
|---|---|---|
| List container, virtualisation | done | Every place loads and makes only the rows seen. At the end comes more: of the cache, of a saved view by its pages, and of a folder the cache has a part of, which the daemon fills (`sync.now`). New mail runs an open view again. |
| Email row | done | Private mode shows the made-up names every screen has (`desk.veil`). A press on a warning says what it is about; the links that lie are known only after the reader has read the mail. |
| Thread row, expand | done | |
| Sender grouping, recipient groups, month heads | done | |
| Selection mode | done | Tick, range with Shift, all shown, all of a view with the pages not read yet, by date. Dates are typed: Blood has no calendar. |
| Selection bar | done | |
| Bulk operations | done | All six steps over the whole folder; closing keeps what is ticked, and the bubble brings it back. A page of the sheet, not a window of its own. |
| Bulk progress, bubble, banners | done | Phases, a question before cancel, small and large, resume or discard after a restart. The offer to resume stands where the toasts are. |
| Row quick actions | done | Order, favorite, hidden ones, size and icons as the person set them. |
| Quick action wheel | done | Compared with today's picture. |
| Swipe on a row | done | By two fingers, by the mouse, all the way, and the setting. Tried with made-up wheel steps only, without a trackpad. |
| Date scrubber, month head | done | Months not read yet stand on it, and letting go on one reads as far as it. The month stands beside a mouse that only hovers, too. |
| Pinned rows | part | Reminders of unanswered mail, and MailVault's Premium notes, which open in the reader. The daily lessons are missing: the reader has no pages for them, and the daemon counts a lesson as read once it was handed out. |
| Snoozed | done | |
| Outbox tray | done | In `compose` (`outbox.blood`), which owns sending. Not in this package. |
| Skeleton, empty, unavailable, offline | done | Like today a spinner, not rows that stand for mail. "No internet" is a banner of the program. |
| List header tools | done | A saved view keeps a layout of its own, and "Restore saved layout" gives it back. The explorer is chosen here and drawn by `find`. |
| Hide view mail | done | |
| View attachments, period download | done | All of a view, a period, or what is ticked; the daemon writes the files and tells how it goes. |
| Tags (section 3) | done | Chips on rows, taking one off, giving tags from menu, bar and `Say.Do`. Making and coloring tags belongs to `settings`. |

19 done, 1 part. Before this round: 16 and 4.

Not missing, since today's list doesn't do it either: a window of its own by double click, moving mail onto a folder with the mouse, the time a snoozed mail wakes in its row, and the animation of a new row. They are in `EmailRow.jsx`, which the list no longer draws.
