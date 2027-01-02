# Results

## Proof 3: native Mac parts (`proofs/mac`, `packages/macparts`): passed in part: a real drop and real drags need a person

Run on this Mac (dark, Reduce Motion off), Blood 0.0.28.

```sh
proofs/mac/try.sh                                                     # the owner's part: one drop, two drags
blood build --release -o /tmp/macproof macproof.main
MACPROOF_CHECK=1 lockf -t 300 /tmp/bloodproofs.lock /tmp/macproof     # about 15 s; MACPROOF_OFF=all (or lights, drop) to see it fail
MACPROOF_CHECK=1 MACPROOF_FULL=1 lockf -t 300 /tmp/bloodproofs.lock /tmp/macproof   # flips the screen once; exit 3: not active, not flipped
clang -fobjc-arc -framework AppKit packages/macparts/checks/lights_check.m packages/macparts/lights.m -o /tmp/lights_check
lockf -t 300 /tmp/bloodproofs.lock /tmp/lights_check                  # LIGHTS_OFF=1 to see it fail, LIGHTS_FULL=1 for full screen
```

Main check: 56 `ok` rows, 0 `BAD`, in Blood's own window. Full screen round: 15 of 15, one flip.

| Criterion | Result | Numbers | Seen failing with |
| --- | --- | --- | --- |
| Window buttons: resize, title, theme, full screen and back | passed | x 16, middle 28 in Blood's window before and after full screen and through resize, title and theme | `MACPROOF_OFF=lights`: x 9, middle 16 |
| Blood's picture, drop view, password field after resize and full screen | passed | picture 5120 x 2880 px in a 2560 x 1440 window, back to 1280 x 880; field 0.0 points off its slot | drop view made not to follow: 640 x 440 in a 900 x 620 window |
| File drop in with paths | passed in part | 2 of 2 paths; AppKit's drag search gives a file drag to the drop view, also over the password field, while clicks go to what is under it | `MACPROOF_OFF=drop`: "no view" |
| Drag out: file and file promise | passed in part | path read back from a private pasteboard; promise wrote 26 of 26 bytes | feature off; no release posted (press stays stuck) |
| Password field | passed | 12 bytes typed and handed back; secure input on with focus; off after the window closes; hidden or removed, the page gets the keyboard | feature off; package made to keep the keyboard (4 rows fail) |
| Light/dark, Reduce Motion | passed in part | dark equals the system's; Reduce Motion equals `defaults read` (key missing: off); changes arrive | feature off |

In full screen AppKit keeps the buttons in a window of its own (`NSToolbarFullScreenWindow`) and the package leaves them
there. The full screen round was not run with the feature off (one flip only); its rows use the same measure that
failed in the other rounds. `blood test`: 53 of 53. The app builds with the package.

### Secure input: what is AppKit's and what is ours
- AppKit turns it off by itself on hide, on removal and on a click elsewhere. Those are told, not judged, or cannot
  fail by taking the package's step away.
- The package's step matters when the window closes (without it secure input stayed on) and for the keyboard: without
  it, after hide or removal nothing on the page has the keyboard. Both rows were seen failing.

### Not proven
- **A real drag, either way.** `beginDraggingSession` never ran in a check (it is replaced by a recorder, so nothing
  can land on the owner's desktop). Run `proofs/mac/try.sh`.
- **Drag routing** was asked of AppKit with its private `_hitTest:dragTypes:` (in the check only). That the real drag
  server uses the same search is inferred from the name, not seen.
- **The system switching light/dark or Reduce Motion.** Only this program's appearance was changed, Reduce Motion was
  injected (getter swapped, notification posted), and only its off value was compared with the preference.
- A check of secure input while the program is not active; input methods, VoiceOver, paste into the field.
- **Linux:** not built here (no Linux sysroot). The stubs compile and have every symbol.

### Good to know
- The password rows need the program to be active. While the owner uses another program macOS may refuse that;
  those rows then say BAD starting with "the program is active and its window key".
- Secure input is system wide: the check refuses to start if another program already holds it.
- Blood has no event for this: after a drag the package posts a left mouse up to the window, or Blood keeps the
  press. Events wake the loop with an event kind Blood does not know (`0x4D50`).
- The password field is a real `NSSecureTextField` above the page, with the system's look, not MailVault's.
  Blood's shell lifts its menus into a second layer above native views (read in `shell_mac.m`, not tried). Because
  the drop view is such a view over the whole window, that layer is used for every menu; its cost was not measured.
- Drops of file promises (pictures out of Photos, mail out of Mail) are not taken.
- The field's own copy of the text cannot be wiped, only cleared.

### What is left
Run `proofs/mac/try.sh`; style the field; take promised files in drops if attachments from Photos must work.
## 4. Signed app: passed, except one click by the owner
`proofs/bundle`, 1 January 2027, macOS 27.3.1, arm64. `check.sh`: 47 lines ok, 0 BAD, 14 s.
The daemon calls itself build `de3887e7-dirty`: its source was read at de3887e7, what was changed on top is not known.

| Part | Result | Seen | Seen failing first |
| --- | --- | --- | --- |
| a. Signed, sandbox on | passed | codesign exit 0; write outside refused (1), network refused (1) | changed copy: exit 1; same program unsandboxed: write works, network answers 61 |
| b. Daemon, empty mailbox | passed | answers after 64 to 66 ms; inbox 0 mails; 0 files open in MailVault, 0 internet connections | one made-up mail: 1; folder it never heard of: unknown; wrong token: refused |
| c. Folder after a restart | **owner's click open** | folder outside the container: refused before the bookmark, open with it, refused again after giving it back | no bookmark: nothing |
| d. Handover | passed | old starts new, new answers, old ends; same daemon pid, 1 interface left, inbox read again | new never answers: old keeps the daemon |
| e. Nothing left after quitting | passed | quit by the call Cmd+Q makes (`terminate:`): daemon ended when asked, 0 processes; 0 login items | the same count shows 1 after `kill -9` of the interface |

### What c does not prove yet
The folder came through `open -a`, not through the panel. macOS gave the leave either way, and the panel was opened once
for 1.5 s and cancelled by the program itself: over a normal Blood window: it showed the right folder, and Open alone would choose it. That a leave
from the panel lasts over a restart is still to be seen: `./choose.sh`, press Open once.

### Found on the way
- **Same signing name.** A bookmark opens only in a program signed with the same identifier. With its own one the second
  program got "not in the correct format". So the Blood interface must be signed as `com.mailvault.app` to open the folders
  people chose in today's app (inferred; tried only with ad hoc signatures).
- **Only `inherit`.** The second program may hold `app-sandbox` and `inherit` and nothing else; with one more right it died
  at launch. The main program cannot be started this way either, so going back from new to old needs another way
  (for example `open` after quitting). Not tried.
- **A killed interface leaves the daemon**, and the next start then gets none, because the old one holds the lock. The real
  app must adopt or replace it, as MailVault does today.
- A stated signing requirement kept the container ours over four rebuilds: no question from macOS. In the system log our app
  only looked up permissions silently and never asked for one. The count of question boxes in `check.sh` was seen to count
  windows, and also counts boxes other programs cause.
- The sandbox let the daemon's socket work without any network right.

### Not proven
- Developer ID or App Store signing, notarization, Gatekeeper, the updater.
- Mail over the network, and the keychain: the daemon ran in portable mode without them.
- Whether a daemon that was handed over can still open a chosen folder. MailVault replaces a daemon it did not start for
  this reason (`must_replace_adopted`).
- The key press Cmd+Q itself; the check makes the call behind it.

### Is the keychain really left alone?
Read from source: in portable mode every read at start goes to a file. Seen: the daemon says `portable: true`, and its log has
the one read at start as "refused" (the file is locked) without the "read failed" line a keychain read would leave. The first
two runs were outside the app, under `sandbox-exec` with an empty home, no `/Users` and no network. That profile also ended
any program using the newer keychain calls, but it did not catch the older ones, so it is no proof by itself.

## Proof 1: email in a web view (`proofs/email`, `packages/webview`): not passed, both drags fail as the criterion is written

Blood 0.0.28, 60 Hz, code at c4348b6, run with the screen unlocked on 1 January 2027. The program has its own loop: step,
move the views, present. The pictures are a 60 Hz film of the real screen, and one frame of movement is 5 points in them
(10 in the scroll check; 6 out and 4 in at the window's edge, see the last round).

**Failed as written:** "the page within 1 frame of its slot" in a pane drag and in a resize by the window's edge. What the
owner sees counts, so the drawn page does, and that trailed by up to 2 and 3 frames. `pane` and `edge` now say BAD for it.
**Open:** selecting words by dragging needs a real hand: `proofs/email/try.sh`.

```sh
proofs/email/check.sh                       # all checks that should pass
proofs/email/check.sh copy-deaf keys-deaf links-let press-let menu-under scroll-late scroll-noclip pane-late edge-late edge-frozen dark-flash   # must fail
proofs/email/last.sh                        # the last round's measurements, waits for an unlocked screen
proofs/email/try.sh                         # the owner's part: drag over words, Command C
```
Exit 0 passed, 1 failed, 2 does not build, 3 the screen is locked (nothing measured).

| Criterion | State | Numbers | Seen failing with |
| --- | --- | --- | --- |
| Scroll under the header | passed, 3 of 3 runs | page off Blood's line in 0 of 254, 267 and 224 pictures, never over the header, no part undrawn; worst gap between frames 24.6, 25.4, 24.9 ms | views a frame late: off in 60 of 206; clip off: over the header in 118 of 267 |
| Menu over the page | passed | 8 of 8; menu's color in 90 of 90 places, its click reaches Blood and not the page | view not told about the menu: 3 of 8 |
| Pane drag | **failed**: drawn page up to 10 points behind (2 frames) | the view itself: off its slot in 0 pictures of 254 to 258 a run, right side within 0.5 points | views a frame late: off in 226 of 256 |
| Resize by the window's edge | **failed**: drawn page up to 12 points behind, once 18 | the view itself: in its slot in every picture, right side within 0.5 points, 9 of 9 runs. Blood's own picture: up to 6.5 points (1.3 frames) short of the window's border in 6 of 9 runs, 0 in the other 3 | views late: 92 of 225; no drawing in the drag: 320 points |
| Select | **open** | a drag, a double click and Shift and click: the posted drag selects nothing, the double click selects its word | no events to the page |
| Copy | passed | Command C copies a selection made by a script | no events to the page |
| j and k after a click in the mail | passed | 5 of 5; j typed in a field of the page stays there | keys not passed on: 2 of 5 |
| Links handed out, not opened | passed | links 5 of 5, 0 connections; press passed on all 4 pages | script off: 1 connection; 4 a page in press |
| No request leaves | passed | 0 connections for 19 kinds of request through mailpage; 15 when allowed | policy opened |
| mailpage height, dark first frame | passed | 10 of 10, heights within 1 point; 0 of 104 pictures light in ten loads | flash on purpose: 65 of 100 light |

**What the eye can see in a resize:** the view follows, but WebKit draws the page inside it at its new width later: up to
10 points (2 frames) in a pane drag, 12 points (2.4 frames), once 18, at the window's edge. In that strip the view's own
background shows. Counting the page's drawing and not the view, "within 1 frame" does not hold in either drag.

### Last round: the same drags today, and the page's color under the page
Screen unlocked, 1 January 2027. All drags move 5 points a frame. In "today" the whole AppKit window is one web view with a header,
a list, a divider and the mail (`plain-edge`, `plain-pane`). It is a light page and not MailVault itself.

| Most the drawn page is behind | Today's way | Blood |
| --- | --- | --- |
| Window's edge, at the border | 10.5 points (2 frames) in 5 of 5 runs, in 45 to 49 pictures a run | the mail: 15 points (3 frames) in 7 of 11 runs, 10 in the other 4. Blood's own picture: 0 in 9 of 11 runs, 5.5 points in one picture in the other 2 |
| Divider | 0 in 3 of 3 runs: the page moves the divider and the mail together | 10 points (2 frames) in 3 of 3 runs |

So the mail's drawing is as late as today or one frame later at the window's edge, and two frames later at the divider. The header,
list and buttons around it are on time in Blood, and late with everything else today.

**With the page's color under it (`Views.ground`) no strip was seen:** 0 pictures with another color in 12 of 12 runs (edge and
divider, light and dark, 3 each; 118 to 220 pictures a run). The page still trailed in these, by up to 10 points, so the criterion stays failed.
Without the color a strip up to 5 points wide showed in 10 of 11 runs; in the one other (`ground-edge-dark-off`) the page did not trail.
The test pages have the ground's color all over: a mail with a background of its own can still show a strip. Words that wrap anew do so late all the same.

**Blood's own picture short of the border** is left in 2 of 11 runs, for one picture of some 130, by one step, which the criterion
allows. The older 6.5 points were one step too: the hand then moved 6 points out and 4 in. The frames sent with nothing new made no difference (`edge-extra`: 2 of 4
runs). Cause not known. It is not Blood's live relayout being off when there is a surface (`can_live_relayout`,
`pkg/ui/window/shell.blood`): this program draws from its own callback and does not use it. Programs on Blood's ready-made `Runner` do
need that: a patch would let it run with surfaces and hand their new places to a callback before the flush. Not applied.
`bare-edge`, Blood without a web view, did not redraw in the drag at all (200 points open), so it says nothing about the cause; why was not looked into.

`last.sh` filmed nothing (0 pictures) in its first five checks, cause not known. They were run again by hand, 3 times each. The
numbers in the table above this section are from the loop and the hand before this round; `scroll` was run once more and passed.

The first unlocked run of `scroll` failed with the window in 0 of 54 pictures: the Mac was locking. It is not counted.

### Ten mails in a thread, both ways (one run each, unlocked)
| | A view for each visible mail | One page for all ten |
| --- | --- | --- |
| Gap between frames, middle and worst | 16.5 and 78.4 ms | 16.6 and 26.9 ms |
| Gaps longer than 25 ms | 15 of 704 | 2 of 699 |
| Blood's own work, middle and worst | 0.39 and 10.87 ms | 0.67 and 22.63 ms |
| Pictures with a part not drawn yet | 367 of 661, up to 94 points | 0 of 661 |
| Memory after scrolling, and 8 s later | 369 and 358 MB | 462 and 462 MB |
| Most while scrolling | 622 MB | 478 MB |
| Page processes | 3, 89 MB | 1, 196 MB |
| A sender can link two mails of the thread | no | yes, with remote pictures allowed |

The scroll goes 60 points a frame, a hard flick. A view for each opens at most 5 at once.

### One mail knows nothing of another (`check.sh apart`): passed
No screen is needed for this one, only a local server that sets a cookie and an ETag, with remote pictures allowed.

| Case | Second request |
| --- | --- |
| Mail A, then B in the same slot | clean: no `Cookie`, no `If-None-Match`, and a picture that may be kept for an hour is asked for anew |
| Mail C in a second slot, A's still open | clean |
| Mail D after the slot was closed and opened | clean |
| Two mails in one bare web view, to see that the check can fail | the ETag comes back, the kept picture is not asked for; with a page address the cookie comes back too |

Seen failing with one store shared by all views: B in A's slot sent the ETag, and there was 1 store for 4 mails. WebKit
itself held the cookie back there, because a mail's page has no address, so the cookie row rests on the stores being apart.
Now every document gets a new view with a store of its own in memory. What the old page said and nobody had read yet is
dropped with it (seen failing: A's last message came out as B's).

**One page for a whole thread shares one store by design.** With remote pictures allowed, a sender whose picture is in two
mails of the thread gets the ETag back, or sees that a kept picture is not asked for again, and so knows that one reader
opened both. That holds also for two senders who use the same tracking server. Only one view per mail prevents it.

### A click on a link told its server at once (`check.sh press`): fixed
Counted on a local server, once per step in a page just loaded, with the screen locked: connections do not depend on it.
Refusing the navigation is too late. WebKit connects when the click asks for it, before it asks the program. Not on
hover, not while the button is down.

| Step | WebKit's own way (`press-let`) | With the package |
| --- | --- | --- |
| Shown, pointer over it, button held down | 0 | 0 |
| Click, click in an image map, middle click, Enter on the link | 1 each | 0 |
| Click in a drawing (SVG), form sent, "Open Link" in the menu, page sets `location` | 0 | 0 |

The same for a mail with remote pictures blocked, with them allowed, for a page that did not come from mailpage, and in the page for a
thread (there without Enter and `location`). The second row was seen failing, the third never connected, so it proves only that nothing got worse.

- The package puts a script of its own into every frame, in a world the page cannot reach (public API). It ends the click
  and hands the address out, once. The refusal of navigations stays as the second line. mailpage keeps its real links.
- A link to a place in the page scrolls there (seen failing without the script). In a view as tall as its page there is
  nothing to scroll: the program would have to do it.
- "Open Link" in the menu hands the address out; "Open in New Window" and "Download Linked File" are taken out. AppKit was seen
  calling this for the real menu; the choice was made by the check. The preview on a hard press is off, untested.
- **Not covered:** `<link rel="preconnect">` in a page that did not come through mailpage: 1 connection when shown. mailpage takes it out: 0.
- Not looked at: name lookups (DNS), which a local server cannot see.
- The left button went straight to the web view here, because behind a locked screen WebKit drops a posted one. `check.sh links`
  posts it as a hand does.

### Own stores cost no memory (screen locked, a comparison only)
A view for each mail took 342 MB with stores of their own and 341 MB with one shared store, with 1 network process both times.

### Found on the way
- **"Moved in 0 of 243 pictures"** (scroll): inferred from the code, not repeated. The first picture that shows Blood's line counts as moved, so even a
  window that stands still gives 1. 0 means no picture showed the line at all, as when the lock screen covers it. The check now
  has a row for "the film shows this window", and a check during which the screen locks ends with 3.
- **Blood's ready-made `Runner`** left the page one frame behind now and then (1 of 228 and 1 of 222 pictures): it
  presents by itself before the views can move. That is still within 1 frame, as the criterion asks; the own loop had 0.
  Unlocked again: 1 of 251. It can not follow a drag of the window's edge: Blood's picture stays 320 points short (`edge-runner`).
- **Blood's loop has no autorelease pool.** Closed web views lived on with their processes, 39 after one trip through ten
  mails. The package now has a pool in every call: 0 left.
- A page loaded before its slot is drawn was laid out with no width and told twice its height, which made the thread jump
  without end. `Views.size` gives it a width first.
- No policy of a page stops `<link rel="preconnect">`: one connection. mailpage takes such links out.
- While the window's edge is dragged AppKit keeps the thread; Blood stops drawing when a web view is in the window. The
  program draws in `ui.poll_live`'s callback instead.
- The own loop does not flush an open input method the way `Window.poll_window` does (that function is private).
- `drawsBackground` of WKWebView is set by key, not a public API.
- Linux not built here (no sysroot); the stubs compile.
## 2. Editor in a web view (`proofs/editor`)

**Passed, except one item of criterion 3: Edit > Undo is greyed out after a toolbar command.**
Blood 0.0.28, macOS 27.3.1, real WKWebView in the Blood window, US keyboard layout.
Run: `proofs/editor/run.sh` (window comes forward twice, under a minute each). `PROOF_OFF=1` shows the failures.

| Criterion | Result | Seen |
| --- | --- | --- |
| 1 typing with key events | passed | 12 keys, 12 change messages |
| 2 bold by toolbar and Cmd+B | passed | also Italic, List, Link and its removal; buttons light from the page's state |
| 3 Cmd+Z, Shift+Cmd+Z, Cmd+A, C, V | passed | |
| 3 Edit menu Undo, Redo after typing | passed | |
| 3 Edit menu Undo after a toolbar Bold | **failed** | the item is disabled; Cmd+Z and a toolbar Undo button do undo it |
| 4 pasted picture and its message | passed | 40 x 30 PNG, `name` image.png, `size` 222 |
| 5 spell check | passed | the system checker returns only the made-up word; 92 red pixels under it, 0 under a right word, 0 when switched off |
| 6 dead key, input method | passed | Option+E, E gives café; marked text shows, commits, and cancels cleanly |
| 7 HTML in = HTML out | passed | 8 of 8 equal `test/expected` and stay the same on a second pass; 7 of 8 differ from the raw input, as the app normalises it |
| 8 keyboard and selection | passed, after two changes below | selection survives a toolbar click; Escape and Cmd+K reach the program; then `j` reaches a Blood shortcut; caret kept, 5 of 5 |
| height | passed | slot 120 / 1082 / 190 / 120 pt for page heights 59 / 1082 / 190 / 59 (120 is the program's minimum) |

Numbers:
- Open to `{type:"ready"}`: 147, 162, 178, 184, 192 ms (five launches; from just before the view is created).
- Key posted to the `input` event in the page, 80 keys: median 0.4 to 0.9 ms, worst 1.6 to 1.9 ms over four runs.
  To the change message read by Blood: median about 2 ms, worst 2.5 to 3.5 ms. Screen drawing is not included.
- Memory (phys_footprint): program 258 to 265 MB, WebContent 42 to 45 MB, GPU process 198 to 206 MB,
  network process 4 MB. No baseline without a web view was taken.

### The crash on 1 Jan 2027, 00:34

The "editorproof quit unexpectedly" dialog is from `editorproof-2027-01-01-003403.ips` (pid 48821), the first
launch of the check build. SIGBUS in `+[NSData dataWithBytes:length:]` called from `check_saw`.
**Cause: our own code**, in this proof's check driver binding: the Blood side declared `fn saw(@ptr line: [u8])`,
which passes only the pointer, while the C function takes pointer and length. It read with a garbage length.
Neither packages/webview nor Blood's runtime was at fault (the frames from the binary are our call; Blood's signal
handler only re-raised). `blood check` accepts such a mismatch, so nothing catches it before the run.
**Fixed** by removing `@ptr`; no crash report since, over all later runs, and `run.sh` now fails a run that leaves one.
The check driver ends every run, failed or not, with an exit status.

While that dialog was up, macOS would not give the program the front. The driver then makes its own process treat
its window as key and says `KEY WINDOW SIMULATED` in the output. No number or result above comes from such a run.
To get a key window the check also brings the program to the front (`activateIgnoringOtherApps`,
`SetFrontProcessWithOptions`), so each run took the front from whatever was open.

### Changes needed outside the proof

- `packages/webview` (own commit): `Views.focus(slot, on)`. Without it a program cannot give the keyboard to the
  page or take it back, and a click on a Blood button leaves the page without it.
- `packages/editorpage`: ProseMirror cancels Escape, so the web view never passed it on. The page now posts
  `{type:"escape"}`. Seen failing and then passing in WKWebView. `dist/editor.html` is rebuilt from `src`, but
  **the whole Chromium suite has not run since this change**, the new test included: the runner has no Playwright,
  and tests are not run on this Mac outside the proofs.

### For the real app

- The toolbar must stay below the title bar (top 36 pt here) or leave the window buttons their place: the first
  layout put Bold under them and the click took the key window away.
- Spelling marks need `WebContinuousSpellCheckingEnabled` in the app's defaults (registered here, as MailVault does).
- A `WKWebView` snapshot does not show spelling marks: anything that snapshots the editor loses them.
- The Edit menu item: WebKit's own undo list does not see commands run by script. Cmd+Z works because the page
  handles the key. A fix would need the menu's `undo:` to be routed to the page, which Blood's fixed menu and the
  generic web view package do not offer today. Whether the current app has the same gap was not checked.

### Not proven

- Events are posted inside the program. No physical key, mouse, menu-bar click or real input source was used; the
  input method is `setMarkedText` / `insertText` on the web view, the menu test calls the item's action.
- The real clipboard was not used: the program's general pasteboard is swapped for a private one.
  Its change count stayed the same.
- Pasting a picture from another app, drag and drop, the link dialog, VoiceOver, other keyboard layouts, window
  resize while typing, a long document under a scrolling slot, and a release build for Linux.
- **Criterion 8, one unexplained failure.** Once, typing after this sequence landed at the start of "stay" where the
  end was expected: `editor.set`, focus, Escape, a key to Blood, focus, type. The later 5 of 5 rounds moved the caret
  with arrow keys first, which is not the same sequence. `PROOF_ONLY=refocus ./run.sh` repeats the failing one 20
  times: 20 of 20 right, screen unlocked, 1 January 2027. The one failure stays unexplained; a rare one is not ruled out.
- It merges with `origin/proof-webview` without conflicts (tree merge only, not built together).

# The shared base (2027-01-01)

Contracts and pass criteria: `BASE.md`. All 146 tests pass on Linux and macOS in CI, and so does the comparison with today's app (151 of 151 parts in 4 themes, 18 wanted differences each).

| Package | Result against its criteria | Left open |
| --- | --- | --- |
| `looks` | All tokens of the 9 palettes as the app computes them; 225 icons; the demo window unchanged to the pixel | No monospace face yet |
| `motions` | Springs 0.01% off framer's (limit 1%), curves 0.0006% (limit 0.5%), nothing drawn at rest | Blood turns views only on Android: spinners and chevrons are drawn as strokes |
| `controls` | 128 of 130 parts alike in Blue and Teal, light and dark, the other 2 are open lists and belong to `layers` | No typing over several lines on the desktop, no password field in Blood (`macparts` has one); every item of a group is a Tab stop; hover changes at once, today over 150 ms |
| `layers` | 23 of 23 parts alike in the same 4 themes | Blood has no menu, listbox or alert role for VoiceOver |
| `client` | 484 calls and 56 events by name; 0.11 ms a small call against the real daemon (empty vault); lost calls are never sent twice | Starting the daemon belongs to the program |
| `words` | Same text as today's `t()` for 6,464 keys in 9 languages; 2,901 groups of dates, numbers and sizes the same | Lines of mixed bold and links don't wrap; error texts (`tErr`) not done |
| `checker` | Finds 2 points and one color step, nothing against itself; a compare takes 0.2 s | No real screen's daemon calls compared yet |

Wanted differences, each with its reason, are in `checker/wanted.txt` (14 lines).
On a MacBook Pro M5 (60 Hz): movements at 58 to 60 frames a second with no gap over 25 ms, a spinner 8% of one core, nothing used at rest; text sharp; Japanese, Korean and Chinese drawn as letters; a small daemon call 0.026 ms against a made-up daemon. Not seen there: open menus and tooltips on screen, VoiceOver, 120 Hz.
To look at it: `blood pkg lock && blood build basesample.main -o base && ./base assets`.

# The nine screens (2027-01-01)

Contract: `SCREENS.md`. Each screen's `ROWS.md` says what of today's app is done, partly there or missing; its `README.md` says why. 850 tests pass. In the states read from today's app, light and dark, all nine look the same but for the wanted differences (`wanted.txt`) and 71 known ones in settings (`left.txt`).

| Screen | Rows done / part / missing |
| --- | --- |
| sidebar | 11 / 2 / 0 |
| maillist | 19 / 1 / 0 |
| find | 9 / 0 / 0 |
| people | 9 / 1 / 0 |
| settings | 12 / 9 / 0 |
| reader | 20 / 19 / 1 |
| compose | 9 / 10 / 0 |
| storage | 6 / 8 / 0 |
| start | 4 / 13 / 1 |

Most of "part" waits for the Mac shell (folders with bookmarks, login item, mail app, updater, keychain), for a second window, or for parts Blood 0.0.28 lacks (typing over several lines, sideways scrolling).
Nine mails sent through a real daemon and a mock server with lost connections and kills on the way: nine arrived, none twice. Not run: real accounts with writing on, Graph and JMAP, VoiceOver, 120 Hz, other languages by eye.

## The app on a Mac (1 January 2027, evening)
- `tools/mac-app.sh` makes `MailVault Blood.app`: icon, fonts, texts, the daemon of MailVault's newest nightly. With
  `--adhoc` CI runs it whole in an empty home laid out like MailVault's sandbox: the app starts its daemon and takes it
  along when it quits. `app.yml` signs with the Developer ID; not run through yet: the certificate isn't in this repository.
- The daemon runs only while MailVault doesn't (`packages/helper`). From the sandbox MailVault keeps its data in its container,
  but the keychain is looked for below the home folder: so the daemon gets `~/.mailvault-blood`, a folder of links to both.
  Seen on CI: the Mac's keychain is found through such links. Not seen: MailVault's own entries, sync with a real account.
- Compared with MailVault's Mac layout too (`today/mac-*.json`): the header row is 56 high, its middle on the window buttons
  (left 16, middle 28, measured in MailVault); banners, first start and previews stand clear of them; scroll bars take no room.
  Not read: the settings and compose windows of their own, `find`'s search and builder (alike in the Linux reading).

### Settings that are stored but do nothing here (2 January 2027)

- `badgeEnabled` and `badgeMode` now drive the number on the Dock's icon.
- `showMenuBar` and `closeToTray` are for Windows and Linux in MailVault; on a Mac neither row shows.
- `composeOpenMode` is not followed: a mail is always written in its own window, as asked on 2 January.
