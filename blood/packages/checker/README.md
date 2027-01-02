# checker

Shows by numbers that a part or a screen drawn in Blood looks and moves like today's desktop app. Today's side is kept in `checker/data`, so no browser is needed to compare.

## What it offers

- `open(assets, dark)`: what is needed to paint without a screen.
- `shoot(w, sh, app, dark, keys, draw, on)`: every key as a `Part`. A key is `<part>.<variant>.<state>`; `hover`, `focus` and `pressed` are made with a real pointer and keyboard event, other states the program draws itself.
- `read` and `find`: one node of a view that is already laid out. `lines(parts)`: the JSON.
- `picture(w, sh, path)`: the view as PNG.
- `follow(...)` and `move_lines`: a movement as values over time, by stepping the clock.
- `Fake.ask`, `Fake.taken`, `call_lines`: a daemon that isn't there and writes down what it was asked.

## Example

`samples/checker/main.blood` is a whole program. The heart of it:

    let w = ui.Scene.open<Did>(64, 400.0, 300.0)
    let sh = checker.open("assets", false)
    let parts = checker.shoot(mut w, mut sh, mut app, false, ["button.primary.rest", "button.primary.hover"], draw, on)
    std.sys.write_text("/tmp/ours.json", checker.lines(parts))?

Then, from the root of the repository:

    node checker/compare.mjs checker/data/parts.blue-light.json /tmp/ours.json --only button
    node checker/compare.mjs checker/data/moves.json /tmp/moves.json --moves
    node checker/compare.mjs checker/data/calls.json /tmp/calls.json --calls

It prints `ok` and `BAD` lines and ends with 1 when there is a BAD one. A key that only one side has is BAD.
`samples/checkcontrols` and `samples/checkmotions` are the programs for those two packages; see `checker/findings-controls.md`.

Only programs can open a window (`ui.WindowHost`), not a library's tests: put yours in `samples/<package>`.

## Today's side

    node checker/today-parts.mjs      # the parts in four themes, 68 s
    node checker/today-window.mjs     # main window at 1440x900 and the calls, 22 s
    node checker/today-moves.mjs      # movements, 3 s

They read the app in `/home/user/mail-vault-app` with its own build plugins and write nothing there. Port 5186.

## Limits

All in `checker/limits.json`: 1 point for place and size, 0.25 for line thickness, 0 for colors, type exact, 1% of the way for movement. One is looser than asked: a color worked out from see-through layers ("mixed" in the JSON) may be one step off, as Chromium's own pixels are up to two steps off there (45 of 306 checked; the other 261 are exact).

## Wanted differences

None yet. One line each in `checker/wanted.txt`: `key | what | why`. Without a reason the file is refused.

## Not checked

- Mac, and screens with two pixels a point.
- What is in a picture, a drawing or the mail's own frame: only its place and size.
- Gradients, glass, letter spacing, and a group that fades as one.
- Chips and the mail list's search against `packages/controls`; `packages/layers`.
- The calls of a real Blood program: only today's calls sent through `Fake`, and broken copies of them.
