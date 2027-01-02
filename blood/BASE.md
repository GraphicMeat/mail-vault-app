# The shared base

Everything a screen is made of, before the first screen. Go given 2027-01-01. Mac only, macOS 15 and newer (the least Blood 0.0.28 builds for).
What the current app does is in `docs/A..F*.md`, and its source is the judge where the two differ.

## Rules
- Failing test first, then the code. Smallest code that does the whole job: no options nobody uses, no parts "for later". A shortcut with a known limit says so in a `shortcut:` comment.
- Same look, motion and behavior as today's MailVault desktop app, measured from its source: sizes, corners, colors, type, hover, pressed, focus, disabled, keyboard, accessible name and role. A wanted difference is written in the package's README with its reason.
- No color, size of type or duration is written twice: colors, faces, corners and layers come from `packages/looks`, motion from `packages/motions`.
- Made-up mail only. Tests never talk to a real daemon, mail account or the network.
- Linux must build and pass `blood test`; anything only a Mac can show is listed in the package's README under "Not checked".
- A package knows only the packages in its row below, and never the program.

## Packages
| Package | Holds | May use |
| --- | --- | --- |
| `looks` | Palettes and every color token (written by `palettes.py`), faces, icons (written by `icons.py`), corners, order of layers, `ink`, `icon`, `paint`, `mix`, `contrast` | `ui` |
| `motions` | MailVault's springs by name, CSS easing and keyframes on a clock, parts that stay until their exit is over, height from nothing to natural, Reduce Motion | `ui`, `motion` |
| `controls` | Button, icon button, switch, checkbox, field, search field, number field, text area, select and combo box face, segmented choice, choice cards, tabs, chips, slider, progress bar and ring, spinner, avatar, badge, setting row | `looks`, `motions` |
| `layers` | One host that draws what lies over the window in MailVault's order: menus, popovers, tooltips, dialogs, alerts, toasts and trays; where they open, what closes them, where the focus goes and returns to | `looks`, `motions`, `controls` |
| `client` | The daemon: every call, every event, token, socket, time limits, reconnect. Runs off the window's thread | `std` |
| `words` | The 9 languages from today's JSON, plurals, `{{name}}` slots, bold and link parts, dates, numbers, sizes | `std` |
| `checker` | Compares a drawn part with today's: reads the sizes, colors and type Chromium gives the real component and those Blood gives ours | `ui`, `looks` |

`looks` is done and is the example to follow.

## How parts talk to the program
Blood's way: a part is a function `pub fn button<M>(mut v: ui.View<M>, c: looks.Colors, key: str, ..., msg: M)`. Parts keep no state; where one is needed (an open menu, text in a field) it is a small struct the program owns, with a `pub fn` that takes the part's own message and returns what happened. Motion state lives in Blood's view (`v.spring`, transitions) or in the structs of `motions`.

## Samples
`samples/<package>` is a small program that shows every part in every state, with made-up words, light and dark. It is what people look at and what the checker measures. Each part's node has a stable key: `<part>.<variant>.<state>`, for example `button.primary.disabled`.

## Passes when
- `motions`: every named spring is within 1% of framer's curve at 20 points, keyframes and easing within 0.5% of the browser's; nothing ticks while nothing moves; Reduce Motion snaps movement and keeps fades.
- `controls` and `layers`: each part within 1 point of today's in place and size, colors equal, same face and size of type, in Blue and one other palette, light and dark; every part works by keyboard alone and has a name and role for VoiceOver.
- `client`: every name in the daemon's `methods.json` and `events.json` can be asked or heard; a lost connection comes back by itself, no call is sent twice, a late answer is dropped.
- `words`: the same text as today's `t()` for every key in all 9 languages, for the counts 0, 1, 2, 5, 11, 21 and 1000000; dates and sizes as today.
- `checker`: finds a part that is wrong by 2 points or by one color step, and finds nothing wrong when comparing a part with itself.

Results go in `RESULTS.md`, one section per package.

## CI
`.github/workflows/ci.yml` runs `tools/ci.sh`: all tests, our parts against today's app in four themes, and each page of the sample window opened for real, with pictures. Linux at every push; macOS once a night when something changed, and by hand with "Run workflow" (its minutes cost ten times as much). The owner's Mac is only for what CI can't show: VoiceOver, 120 Hz, trackpad, his own eyes.
