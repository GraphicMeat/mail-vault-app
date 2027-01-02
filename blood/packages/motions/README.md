# motions

MailVault's movement for Blood: what framer-motion and the app's CSS do today, with the same numbers.

- **Springs for Blood's own tools**: `POP`, `SLIDE`, `BAR`, `NOTE` with `v.spring`, `.enter` with `Style.transition`; `spring(stiffness, damping)` converts any other exactly.
- **Ways** for `Glide` (one number on its way): `FADE`, `TOAST_TIME`, `SWAP_TIME`, `PRESS`, `QUICK`, `FEEDBACK`, `STATE`, `TRANSITION`, `HANDOFF`, `POP_WAY`, `SLIDE_WAY`, `BAR_WAY`, `NOTE_WAY`.
- **`Part`**: comes, stays until it has left, turns around half way. One `Entrance` for each kind in the app: `DIALOG`, `BACKDROP`, `MENU`, `TOAST`, `TOAST_TOP`, `BULK`, `SELECTION`, `TRAY`, `BUBBLE` and so on.
- **`Fold`**: from nothing to the content's height and back. **`Swap`**: the old view leaves fully, then the new one comes.
- **`Once`**: a keyframe played when asked (`Nudge`, `FolderFlash`, `OpLanded`, `CustodyGlyph`). `turn`, `spin`, `pulse`, `pulse_soft` go on while something waits.

Use a Blood spring where one will do. A `Part`, `Fold`, `Swap`, `Glide` or `Once` belongs to the program's state.

```blood
pub struct State { toast: motions.Part = motions.part(motions.TOAST) }

// in `on`: no time needed, the next frame is the start
s.toast.show()

// in the `.Draw` arm, right before `draw`, with lw.session.scene
s.toast.settle(motions.now(scene))
motions.place(mut scene, ui.key("root").child("toast"), s.toast.pose())

// in `draw`
if s.toast.there() { v.col("toast", ...) { ... } }
motions.keep(mut v, s.toast.moving())   // last: asks for the next frame, or for none
```

`place` needs the scene, so the program runs the loop itself (`show` in `samples/motions/main.blood`), not `ui.app.run`. A part that is leaving (`there()` but not `is_open()`) should take no clicks: leave its messages and `blocks_input` off.

With Reduce Motion Blood's springs stop, also the one behind `keep`. The program adds, in its shell: `if s.reduced && moving { r.sh.every("motions", motions.TICK, .Frame) }`. Blood 0.0.28 doesn't tell about Reduce Motion on a Mac: the program has to ask macOS and set `WindowSpec.motion`.

See it: `blood build motionsample.main -o /tmp/motions/app && /tmp/motions/app "$PWD/assets"`. Today's numbers are in `sampled_tests.blood`, written by `sample.cjs`.

## Measured

Farthest from today, 20 points each: springs 0.01% of the way (limit 1%), curves and keyframes 0.0006% (limit 0.5%). Each spring also lands within 16 ms of framer's.
On Linux the sample draws once at the start and not at all in 4 s of rest; after a movement it stops within about 33 ms.

## Different from today, wanted

- With Reduce Motion, folds snap to their height. Today they don't: framer-motion 10.18 snaps only transforms, though `docs/D` says width and height too. The base's rule is that size snaps.
- The ring of the nudge is a border the caller draws (`Pose.ring`, 0..1, of 3 points).

As today, a part that leaves with Reduce Motion jumps to its far place and fades there.

## Limits of Blood 0.0.28

- Nodes turn on Android only. The nudge has no tilt of 1 degree, and icons that turn (refresh, chevrons) are drawn on a canvas with `Pt.rotate`, as in the sample. `docs/D` counts on `Style.rotation`.
- `group_opacity` works on Android only too: in a fade, what lies under a part's own children shows through a little.
- `place`, `now` and `height_of` use `Scene.motion` and `Scene.slab`, which Blood may change. Only `frames.blood` touches them.

## Not checked

- A Mac: pace at 60 and 120 Hz, sharpness of text in a moving part, cost of a frame.
- The pace on Linux: this machine draws in software, 20 to 55 ms a frame.
