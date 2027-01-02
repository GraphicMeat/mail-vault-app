# screens/sidebar

Writes `desk.folders`, `desk.views`, and `desk.screen` for Contacts, Insights and Notes. Opens places with `Say.Go`.

## Offers
- `State.draw_tabs<M>(v, d, w, send)`: the folder tabs above the list, `w` wide. The program asks `desk.tabs_shown()`.
- `State.follow_width(d)`: folds the sidebar to the rail under 900 wide and unfolds what it folded itself. Called as the
  app starts; the program should call it whenever the window's size changes.
- Spots: `Main` (sidebar or rail), `Tabs`, `Hud` (folder move cards, and the bubble beside an account), `Panel`/`Dialog` with keys `sidebar:*`.
- Hears `Say.NothingUnread`: the open folder's row flashes twice.

## Wanted differences
Each one the checker finds stands in `wanted.txt` with its cause. Most are one: the checker measures today's backup mark
with the 2 points of ground round it, 16 wide, and ours without, 12. Both look the same. Next come the Discord and X
letters and the rows today's page still holds behind the bottom bar. On purpose the switcher's menu scrolls so that Add
Account stays in reach, where today's cuts it off, and nothing that is out of sight is drawn.

The open tab's Inbox icon is blue on blue and every avatar carries the "never backed up" mark in today's app too.

## Accounts' pictures
The person's own (`accountImages`), else Gravatar's through the daemon, which sends a hash of the address. Nothing is
asked in private mode, with the switch off, for an address signed in with Google, or while the sign-in isn't known.

## Reads
`folders.status`, `folder_move.plan`, `credentials.get` and `gravatar` are refused while only reading, so a program started with
`--read-only` shows no unread numbers of the server, moves no folders and has no Gravatar pictures.

## Wanted from the base
- `App.settle`, after the window's size is set: `a.sidebar.follow_width(mut a.desk)`.
- A call that moves the window while the button is down on the header or the rail's top: on a Mac `performWindowDragWithEvent:`, and a double click as the system's title bar takes it. Blood's `ui` has none.
- `frame.RAIL` of 92 on a Mac, for the window buttons.
- A menu or panel of `layers` with today's air: 5 to 10 points less.
- `controls.field(.., enter: Option<M>)`: Enter in a form field; the name dialog has a field of its own until then.
- A daemon method for the numbers of `get_transfer_stats` (`transfer_stats::read_all` in the core): `{accounts: {id: {days, today, week, month, year}}}`. Until then the bubble beside an account shows today only, from `policy.accounts`.
- The checker measuring today's icons without their padding, and knowing the faces 23 to 27.

## Not checked
- macOS: the window buttons' room (brand hidden, collapse at x 88) was never seen on a Mac.
- The bubble in a real window: a made-up pointer opened it in a picture; the 400 and 220 ms weren't timed by hand.
- A real daemon: all runs use made-up answers.
- A screen reader. An Outlook account for real: its folder calls are tested against made-up answers only.

## Notes
- What hears the pointer (`on_input_masked`, `layers.context`) stands right after the box it belongs to. Inside the box
  Blood takes it without a word and never calls it.
- Folder names sort without locale collation.
- A lost or timed out folder change is never sent again; the folders are read from the server instead.
- `samples/checksidebar` draws every state of `scenes.mjs` for the checker.
