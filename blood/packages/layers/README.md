# layers

One host draws everything that lies over the window, in the order of `looks.LAYERS`. The program owns one small struct, `Over`; `Over.on` takes the layers' own message (`Act`) and gives back what happened (`Did`).

- **Lists and menus**: `Over.open(key, name, at, pop, ..)` at a control (`At.Node`) or a point (`At.Point`). `Pop` is `Menu` (`Item`: icon, hint, tick, line above, danger, disabled, `sub`), `Select`, `Combo` with its filter, `Info` or a `Panel` the program fills. `context` after a part gives the place of a right click.
- **Dialogs**: `Over.ask(dialog, ..)` with a `Dialog`, `alert(..)` or `confirm(..)`. `fixed` can't be dismissed. One opens over another.
- **Toasts**: `Over.toast(toast, ..)` with a `Kind`, a `Side` and a `rank` in its stack; `TOAST_MS`, `UNDO_MS`. The same `key` again changes the one that is there.
- **Tooltips**: `controls.icon_button_with(..) { mut v, id => layers.tip(mut v, over, id, text, send) }`. Right after another part: with `v.last_id()`.
- **All of them**: `Over.close`, `Over.is_open`, `Over.moving`. `host` asks the program through `Part` for what only it can draw.

```blood
// on
.Delete => s.over.ask(layers.confirm("delete", "Delete this folder?", "Its letters go with it.", "Delete", "Cancel", true), mut cmds, |move a| .Layer(a))
.Layer(a) => match s.over.on(move a, mut cmds, |move a| .Layer(a)) { .Chose { key, id } => s.chose(key, id), _ => {} }

// draw: the last thing in the stack "root", which fills the window
v.stack("root", ui.Box { w: .Fill, h: .Fill }) { mut v =>
    page(mut v, s)
    layers.host(mut v, c, s.over, |move a| .Layer(a)) { mut v, part => s.part(mut v, part) }
}
motions.keep(mut v, s.over.moving())
```

Right before each `draw` the program calls `s.over.settle(mut lw.session.scene)`, so it runs Blood's `Runner` itself: see `samples/layers/main.blood`. That stack must be called `root`.

## Measures

`measure/today.json` holds the shipped layers as Chromium shows them, in Blue and Graphite, light and dark; `measure/measure.mjs` says how to read them again. `measured_tests.blood` holds every state against it, `logic_tests.blood` the keys, the pointer and the focus. `samples/checklayers` draws the 23 keys of `checker/` that lie over the window: run as its first lines say, all are alike in Blue and Teal, light and dark, with the reasons in `checker/wanted.txt`. `samples/layers <assets>` opens each state by button, `samples/layers <assets> menu.sub dark` shows one.

## Other than today, and why

- Menus have a tick and a submenu: today a checked item shows nothing, and only the phone has submenus.
- A menu at a button turns over when there is no room below; today it is only pushed back in.
- The ring on a menu row lies inside it; today its sides are cut off.
- A menu with a tick or a chevron is as wide as its widest row needs; today the label breaks.
- See-through grounds are mixed beforehand, and the scrim's strength follows the page's color: Blood mixes light, a browser mixes values.
- The loader in a running tray is an arc that turns: Blood can't turn an icon.

As today: toasts don't wait under the pointer, dialogs leave at once, menus don't fade.

## Limits

- Blood has no role for menu, menu item, list, option or alert. Dialogs, menus and select lists are dialogs, as today; toasts and tooltips polite live regions, menu rows are buttons with their state (ticked, off, open), rows of lists are radio choices.
- A `Panel` has one unseen Tab stop, which keeps Tab inside it.
- Type-to-find and the filter ignore case for a to z only.
- On the Mac Blood leaves `frost` out while a live web view lies under the layers.

## Not checked

Nothing here has run on a Mac: VoiceOver, clicks above a web view, the strength of the blur, the scrim's strength, Retina, Reduce Motion, the up arrow in the combo's field. Pictures were compared by eye in Blue only; Graphite by the tests.
