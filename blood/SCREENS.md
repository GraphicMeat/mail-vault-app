# The screens

MailVault's window in Blood: nine packages in `screens/`, one program in `app/`. Go given 2027-01-01: all nine at once.
What today's app does is in `docs/A..E*.md`; its source is the judge where the two differ. The base they are made of is in `BASE.md`.

| Package | Holds | Its rows | Settings pages |
| --- | --- | --- | --- |
| `sidebar` | Sidebar, rail, folder trees and dialogs, views list, groups, folder tabs above the list, customize | A §1 | |
| `maillist` | The list in all its modes, rows, threads, selection, all that is done to mail, bulk operations, wheel, swipe, snooze, tags on rows, follow-ups, header tools, loading and refreshing mail | A §2, tags of §3 | |
| `find` | Search bar, tokens, filters, results, saving as a view, views and their editor, explorer, index progress | A §3 | views |
| `reader` | The open mail, its web view, threads, chat, actions, alerts, attachments and their preview, export | A §4 (chat), B §1, §2 | |
| `compose` | Writing, its web editor, recipients, drafts, sending, undo, outbox, send later, templates, signatures in use | B §3 | templates |
| `settings` | The settings' frame, search, Regular and Advanced; looks, mail preferences, accounts, groups, devices, security, tracking, encryption, network, language, daemon, logs, help | C §1, §2 | all others |
| `storage` | Storage and index, data usage, backup, restore, time capsule, portable, migration, imports, and their banners, trays and chips | C §2, §4 | storage, data-usage, backup, time-capsule, portable, migration |
| `start` | First start, adding an account, keychain and unlock screens, offline banners, Premium and billing, updates, bug report | C §3 | billing |
| `people` | Contacts, insights, notes, focus sessions, AI, auto tags, cleanup, unsubscribe, codes | C §2, §3 | cleanup, auto-tags, ai-providers, unsubscribe |

Not built here: phone, lessons and tips, the focus scenes in 3D, the camera. Where they would open, nothing is shown yet.

## How a screen talks
A screen is a `State` and a `Msg`, with six functions; look at any of the nine for their exact form.

- `on(m, desk)`: what the person did. `hear(h, desk)`: what came from elsewhere: answers, events, other screens, its layers, web views, files.
- `draw(v, desk, spot, send, hole)`: fills one `frame.Spot`. Own things go in `v.scope("<name>", ..)`; where another screen's part belongs, outside that scope, `hole(mut v, .Search)`.
- `fills(desk, spot)`: whether it has something to show in `Banner`, `Hud`, `Over` or `Fatal`.
- `settle(scene, desk)`: right before each draw, for `motions`. `moving()`: true while something moves, and false again after.

A screen does nothing itself. It writes orders on the desk (`desk.call`, `say`, `open`, `dialog`, `toast`, `web`, `after`, `set`, ..) and the program carries them out. So no function of a screen has `needs`, and every test reads the orders.
Keys of layers begin with the screen's name: `list:menu` (the name is `frame.Who.name`). Web views and password fields use the screen's own hundred slots, `Who.slots()`.
Each field of `frame.Desk` has one writer, named in its comment. The others read it. Tell of a change with `desk.say(.RowsChanged)` and so on.
Every screen needs what others do: `Say` has it. Mail is changed only through `Say.Do`, settings only through `desk.set`.

## Rules
- All of `BASE.md`'s rules: failing test first, smallest code, no second color or duration, made-up mail only.
- **Nothing may be lost.** Sending, drafts, delete and move get tests with the connection lost before, during and after the call (`CallError.Unavailable`, `.Lost`, `.TimedOut`): never sent twice by itself, never shown as done when it isn't known, always a way back. They pass, and `tools/actions.mjs` does the same to a real daemon: the program writes by default, `--read-only` turns that off.
- Words come from `desk.words` with today's keys, never written in the code. If a text has no key, say so in your README.
- Every control by keyboard, with a name and a role. Today's shortcuts work.
- Lists of 10,000 rows scroll at 60 frames: draw only what is seen, never walk all rows in `draw`.
- A package of `packages/` is changed by its owner only. What you miss there goes in your README under "Wanted from the base".

## Shown to be right
1. `screens/<name>/scenes.mjs` names the states of today's app to match; `node checker/today-scenes.mjs screens/<name>/scenes.mjs [--dark] [--only ..] [--pictures]` reads them from the real thing with made-up mail: `today/light.json`, `dark.json`, `calls.json`, `answers.json`. Pictures aren't committed. `--mac` reads the window as it is on a Mac into `mac-light.json` and `mac-dark.json`, which keep only the states drawn otherwise there; what differs on a Mac alone and is wanted goes in `wanted-mac.txt`. A Mac's web view gives a line of text whole points (18 for 18.9): the reading does that too, and so do our screens where `d.mac` is set.
2. `samples/check<name>` draws the same states with our screen from the same answers (`frame.made`, `Made.serve`) and writes them for `node checker/compare.mjs <today> <ours>`; `samples/checklayers` is the example. A state is reached as a person would, through `on` and `hear`.
3. The same for what is asked of the daemon: `compare.mjs --calls`. A call today makes that ours doesn't is BAD, unless it stands in `wanted.txt` with its reason.
4. Wanted differences go in `screens/<name>/wanted.txt`, one line each with the reason.
5. `screens/<name>/ROWS.md`: every row of the inventory that is yours with `done`, `part` or `no`, and for the last two what is missing and why. Honest: a second person compares it with today's app.
6. To look at the whole window: `blood build mailvault.main`, then `mailvault --made-up checker/data/answers.json --made-up screens/<name>/today/answers.json --assets assets --size 1440x900`.

## Reading real mail
`packages/client/names.py` lists the calls allowed while reading only. A screen's README names under "Reads" each further call it needs that changes nothing, with the line in the daemon's source that shows it. Some with a harmless name change something, so a name proves nothing.

## Joined up (after the first round)

- `desk.advanced`, written by the settings: the open page shows all it has (Advanced, or a search result only Advanced has). Only Backup has a shorter page without it: `screens/storage` draws it as high as it is, in the settings' scroll and over their line "N more in Advanced settings". `Say.PageShown` comes again when this changes.
- `Spot.Tabs { width }`: the folder tabs over the list, `frame.TABS_H` high, there while `desk.tabs_shown()`. The sidebar fills it.
- `Say.PageShown { page, spot }` goes to all: the settings show this page, or none ("" when closed). The owner of the page loads and stops with it, not with `Say.Settings`.
- `Say.ScheduledMail`, `Say.ChangeServer { account }`, `Say.Pick { mails }`, `Say.SearchFor { text: "" }` (opens the search).
- `desk.login(account)`: the account for a mail call. It has its secrets only in a program that may write; a program that only reads never asks for them.
- `desk.picture(key, bytes, side)` or the order `Picture { file }` (a file of `assets/pictures`), then `desk.pictures.get(key)` with `View.image`. Pixels are made on the Mac only: on Linux the picture stays missing, so draw what stands for it.
- `Heard.Quit`: keep what is typed. Calls made then are still sent.
- Palette, light or dark and language follow `desk.set` at once. Lists and menus open above whatever fills `.Over`.
- Only reading: `client.harmless` says which calls pass, by name and by params. A call that carries an account never does.

After the second round:

- `Place.Unified { group, folder }` (`folder` is a use such as `\Sent`), `Say.More`, `Say.NothingUnread`, `Say.Unsubscribe { mail }` (to `people`), `Say.Page { key, at }` (to the reader).
- `Spot.Beside { w }`: the reader shows `desk.beside` there, beside a page of `people`.
- `desk.more`, `desk.view_state` (list), `desk.building` (find), `desk.names` (people), `desk.quiet` and `desk.held` (focus session: the notices that wait), `frame.VERSION`, `frame.rail()`.
- `desk.veil(what, text)` covers what belongs to people in private mode, by `packages/privacy`. No screen has a mask of its own.
- `looks.*_TAB`: digits of one width; `looks.MONO`; weight 550 is `SEMIBOLD`, 650 `BOLD`. `layers.Pop.Panel { w, pad }`; a `.Confirm` with an `icon` shows it.
- What was drawn in a box hears right clicks, double clicks and wheels only when `layers.context` or `on_input_masked` follows the box's closing brace.

After the third round:

- `tools/screens.sh <folder with the built check samples>` compares all nine screens with today's, light and dark, and as on a Mac where that was read; CI runs it. `screens/<name>/left.txt` holds how many differences are known and not wanted yet: lower it, never raise it. No screen has any.
- The folder's id at Outlook is `client.Folder.id` (`_graphFolderId`). The sidebar folds by itself under 900 points.
- `assets/editor.html` is a copy of `packages/editorpage/dist/editor.html`: copy it again after building that.
- Still wanted by the screens is listed in each README under "Wanted from the base".

After the fourth round:

- `Order.Notify(Notice)`; `Order.NotifyOf { account, notice }` asks the settings first whether that account may; `Order.Arrived { notice }` hands on what `sync.events` says of new mail. `desk.held` keeps the notices of a focus session, also over a restart.
- `Say.SignInAgain { account }` (to `start`) and `desk.signing`, `desk.pointed` (the list), `desk.remote_images` (the reader).
- `desk.passing`: a folder for a file that only goes on to another program. "" when there is none.

For the system (2027-01-01):

- `desk.pick_folder(who, tag)` is answered by `Heard.Files`. `desk.open_file(who, tag, path, with)`, `programs(who, tag, path)`,
  `mail_app(who, tag, make)`, `login_item(who, tag, set)` and `eject(who, tag, path)` are answered by `Heard.System { tag, what }`.
- `desk.reveal(path)`, `drag_out(path, name)` (ordered where a drag begins), `app_icon(name)` and `quit()` get no answer.
  The program sets the icon by itself when the setting `appIcon` changes.
- `desk.downloads` is the person's Downloads folder, "" when it isn't known.
- A pressed mail link of another program arrives as `Say.Write { kind: .New, to: "mailto:.." }`.
- Tests answer these orders with `frame.pretend(order)`. `mail_app(.., true)` and `login_item(.., .Some(..))` only for a person who pressed it.
- `Say.Answered { mail, forward }`: compose tells the list that an answer has left. `frame.PROGRAM` is this program's version.
- While only reading, neither the mail app nor the login item is changed: the answer says how they stand.
- Transfer figures: the daemon has no method for them, so there is no order either.

## Against the real daemon (2027-01-01, Linux, a made-up account)

The whole window read a real daemon's vault with `read_only`: list, previews, conversations, a letter from the vault, settings, search without a hit. Found and fixed there: search never ended (`terminal` is a word, not true or false), J stood still in a conversation, previews were missing and a message about changes came at the start.

- A refused call gets a message only when something was to be changed: `LOOKS` in `app/app.blood` names the ones that only look.
- Previews while only reading come from `maildir_read_light_batch`, as `body.previews` may ask the server.
- Without today's app the list fills by itself: `mailboxes.load` for every account with a login, and `sync.context` when nobody else gave one (`screens/maillist/server.blood`). Not there: the folders of a brand-new Graph account, which the daemon refuses to list that way, and `sync.owner`, so a scheduled check does not begin with the open folder.

## Every action against a real daemon

`node tools/actions.mjs --app <mail-vault-app> --program <mailvault>` (Linux) does with pointer and keyboard what a person does to mail, in a home of its own with MailVault's mock servers, and reads on the servers and in the vault what came of it: exactly what was wanted, and nothing else. It also cuts the connection during a star, a move, a delete and a send. Its head says what to build. Not in `tools/ci.sh`: the daemon and the mocks are built from mail-vault-app, which that job does not have. Places of buttons are fixed points in a window of 1440x900: who moves one changes the script's table.

Not seen there: the text of a mail being written (Linux has no web view), files from the system's dialog, Outlook and JMAP.
